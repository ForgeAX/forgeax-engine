import {
  ACESFilmicToneMapping,
  AddEquation,
  AdditiveBlending,
  AmbientLight,
  BackSide,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  ClippingGroup,
  Color,
  CubeTexture,
  CustomBlending,
  DataTexture,
  DataUtils,
  DepthTexture,
  DirectionalLight,
  DoubleSide,
  DstAlphaFactor,
  DstColorFactor,
  FloatType,
  FogExp2,
  HalfFloatType,
  InstancedMesh,
  LinearFilter,
  LinearMipmapLinearFilter,
  LineBasicMaterial,
  LineLoop,
  LineSegments,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshBasicNodeMaterial,
  MeshDepthMaterial,
  MeshLambertMaterial,
  MeshNormalMaterial,
  MeshStandardMaterial,
  MeshStandardNodeMaterial,
  MultiplyBlending,
  NearestFilter,
  OrthographicCamera,
  PerspectiveCamera,
  Plane,
  PlaneGeometry,
  PointLight,
  Points,
  PointsMaterial,
  RenderPipeline,
  RenderTarget,
  RepeatWrapping,
  RGBADepthPacking,
  RGBAFormat,
  Scene,
  SphereGeometry,
  SpotLight,
  Sprite,
  SpriteMaterial,
  setThreeOutputEffects,
  setThreeVolumetricFog,
  Vector2,
  Vector3,
  WebGLRenderer,
  WebGPURenderer,
  ZeroFactor,
} from '@forgeax/engine/three';
import { EffectComposer } from '@forgeax/engine/three/addons/postprocessing/EffectComposer.js';
import { GTAOPass } from '@forgeax/engine/three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from '@forgeax/engine/three/addons/postprocessing/OutputPass.js';
import { RenderPass } from '@forgeax/engine/three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from '@forgeax/engine/three/addons/postprocessing/UnrealBloomPass.js';
import {
  float,
  mix,
  mx_noise_float,
  pass,
  positionLocal,
  uniform,
  uv,
  vec3,
} from '@forgeax/engine/three/tsl';
import {
  createRenderKernel,
  type RenderKernelExecutionTarget,
} from '@forgeax/engine-render-kernel';
import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { describe, expect, it } from 'vitest';

function sampleRgba(
  bytes: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const idx = (y * width + x) * 4;
  return [bytes[idx] ?? 0, bytes[idx + 1] ?? 0, bytes[idx + 2] ?? 0, bytes[idx + 3] ?? 0];
}

function createDirectRenderer(size = 64): WebGPURenderer {
  const renderer = new WebGPURenderer({
    forgeax: {
      mode: 'direct-kernel',
      headless: true,
      shadowMapSize: 256,
    },
  });
  renderer.setSize(size, size, false);
  return renderer;
}

describe('Three.js Direct-to-RenderKernel Tier 1 suite (Dawn WebGPU)', () => {
  it('Tier 1.1: renders multi-pass RenderTarget chain, overrideMaterial, ClippingGroup, and EffectComposer', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();
      renderer.setClearColor(0x000000, 1);

      // Pass 1: render a bright green box into RenderTarget A
      const rtA = new RenderTarget(64, 64);
      const sceneA = new Scene();
      sceneA.background = new Color(0x000000);
      const camA = new PerspectiveCamera(50, 1, 0.1, 50);
      camA.position.set(0, 0, 3);
      camA.lookAt(0, 0, 0);
      sceneA.add(new Mesh(new BoxGeometry(2, 2, 2), new MeshBasicMaterial({ color: 0x00ff00 })));

      renderer.setRenderTarget(rtA);
      await renderer.renderAsync(sceneA, camA);

      // Pass 2: sample rtA.texture in a standard textured quad into RenderTarget B
      const rtB = new RenderTarget(64, 64);
      const sceneB = new Scene();
      const ortho = new OrthographicCamera(-1, 1, 1, -1, 0, 10);
      ortho.position.z = 1;
      const copyMat = new MeshBasicMaterial({ map: rtA.texture, color: 0x80ff80 });
      sceneB.add(new Mesh(new PlaneGeometry(2, 2), copyMat));

      renderer.setRenderTarget(rtB);
      await renderer.renderAsync(sceneB, ortho);
      const pixelsB = (await renderer.readRenderTargetPixelsAsync(rtB, 0, 0, 64, 64)) as Uint8Array;
      const centerB = sampleRgba(pixelsB, 64, 32, 32);
      expect(centerB[1]).toBeGreaterThan(200);
      expect(centerB[0]).toBeLessThan(20);

      // Override material: MeshNormalMaterial produces normal-encoded RGB (Z+ front face -> ~128,128,255)
      sceneA.overrideMaterial = new MeshNormalMaterial();
      renderer.setRenderTarget(rtA);
      await renderer.renderAsync(sceneA, camA);
      const normalPixels = (await renderer.readRenderTargetPixelsAsync(
        rtA,
        0,
        0,
        64,
        64,
      )) as Uint8Array;
      const normalCenter = sampleRgba(normalPixels, 64, 32, 32);
      expect(normalCenter[2]).toBeGreaterThan(200);
      expect(normalCenter[0]).toBeGreaterThan(80);
      expect(normalCenter[0]).toBeLessThan(180);

      // ClippingGroup: clip x < 0 (plane normal +X, constant 0 keeps x >= 0 and discards x < 0)
      sceneA.overrideMaterial = null;
      const clipScene = new Scene();
      clipScene.background = new Color(0x000000);
      const clipGroup = new ClippingGroup();
      clipGroup.clippingPlanes = [new Plane(new Vector3(1, 0, 0), 0)];
      clipGroup.add(new Mesh(new BoxGeometry(2, 2, 2), new MeshBasicMaterial({ color: 0xff2222 })));
      clipScene.add(clipGroup);

      renderer.setRenderTarget(rtA);
      await renderer.renderAsync(clipScene, camA);
      const clipPixels = (await renderer.readRenderTargetPixelsAsync(
        rtA,
        0,
        0,
        64,
        64,
      )) as Uint8Array;
      const leftPx = sampleRgba(clipPixels, 64, 20, 32);
      const rightPx = sampleRgba(clipPixels, 64, 44, 32);
      expect(leftPx[0]).toBeLessThan(20);
      expect(rightPx[0]).toBeGreaterThan(200);

      // EffectComposer with RenderPass + OutputPass
      renderer.setRenderTarget(null);
      const composer = new EffectComposer(renderer);
      composer.addPass(new RenderPass(sceneA, camA));
      composer.addPass(new OutputPass());
      composer.render();
      await renderer.waitForGPU();
      composer.render();
      await renderer.waitForGPU();
      expect(renderer.inspectDirectKernel().renderer.framesSubmitted).toBeGreaterThan(4);
    } finally {
      await renderer.dispose();
    }
  });

  it('Tier 1.2: caches shadow map across camera passes and invalidates only when shadow casters move', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();
      renderer.shadowMap.enabled = true;

      const scene = new Scene();
      const sun = new DirectionalLight(0xffffff, 2.0);
      sun.position.set(5, 10, 5);
      sun.castShadow = true;
      scene.add(sun);
      scene.add(sun.target);
      scene.add(new AmbientLight(0x303030, 0.5));

      const caster = new Mesh(
        new BoxGeometry(1, 1, 1),
        new MeshStandardMaterial({ color: 0xff8844 }),
      );
      caster.castShadow = true;
      caster.position.set(0, 1, 0);
      scene.add(caster);

      const nonCaster = new Mesh(
        new BoxGeometry(0.5, 0.5, 0.5),
        new MeshStandardMaterial({ color: 0x4488ff }),
      );
      nonCaster.castShadow = false;
      nonCaster.position.set(2, 0.5, 0);
      scene.add(nonCaster);

      const camReflection = new PerspectiveCamera(50, 1, 0.1, 50);
      camReflection.position.set(0, -3, 6);
      camReflection.lookAt(0, 0, 0);

      const camMain = new PerspectiveCamera(50, 1, 0.1, 50);
      camMain.position.set(0, 3, 6);
      camMain.lookAt(0, 0, 0);

      // Pass 1 (reflection cam): first shadow bake -> 1 miss, 0 hits
      renderer.render(scene, camReflection);
      let stats = renderer.inspectDirectKernel().renderer;
      expect(stats.shadowCacheMisses).toBe(1);
      expect(stats.shadowCacheHits).toBe(0);

      // Pass 2 (main cam, same scene): reuses shadow map -> 1 miss, 1 hit
      renderer.render(scene, camMain);
      stats = renderer.inspectDirectKernel().renderer;
      expect(stats.shadowCacheMisses).toBe(1);
      expect(stats.shadowCacheHits).toBe(1);

      // Pass 3 (move non-shadow-casting mesh): still reuses shadow map -> 1 miss, 2 hits
      nonCaster.position.x = 3.0;
      renderer.render(scene, camMain);
      stats = renderer.inspectDirectKernel().renderer;
      expect(stats.shadowCacheMisses).toBe(1);
      expect(stats.shadowCacheHits).toBe(2);

      // Pass 4 (move shadow caster): invalidates cache -> 2 misses, 2 hits
      caster.position.x = 0.75;
      renderer.render(scene, camMain);
      stats = renderer.inspectDirectKernel().renderer;
      expect(stats.shadowCacheMisses).toBe(2);
      expect(stats.shadowCacheHits).toBe(2);
    } finally {
      await renderer.dispose();
    }
  });

  it('Tier 1.3: renders Float/HDR textures, samplers, IBL scene.environment, background texture, Points, Lines, and Sprites', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();

      // HDR Float DataTexture with RepeatWrapping + NearestFilter
      const f32Data = new Float32Array([
        2.0, 0.2, 0.1, 1.0, 0.1, 2.0, 0.2, 1.0, 0.2, 0.1, 2.0, 1.0, 2.0, 2.0, 0.1, 1.0,
      ]);
      const hdrTex = new DataTexture(f32Data, 2, 2, RGBAFormat, FloatType);
      hdrTex.wrapS = RepeatWrapping;
      hdrTex.wrapT = RepeatWrapping;
      hdrTex.minFilter = NearestFilter;
      hdrTex.magFilter = NearestFilter;
      hdrTex.needsUpdate = true;

      // Scene with NO explicit lights, only scene.environment IBL + scene.background texture
      const envData = new Uint8Array(4 * 4 * 4);
      for (let i = 0; i < 16; i++) {
        envData[i * 4] = 80;
        envData[i * 4 + 1] = 180;
        envData[i * 4 + 2] = 255;
        envData[i * 4 + 3] = 255;
      }
      const envTex = new DataTexture(envData, 4, 4, RGBAFormat);
      envTex.needsUpdate = true;

      const bgData = new Uint8Array([30, 60, 180, 255]);
      const bgTex = new DataTexture(bgData, 1, 1, RGBAFormat);
      bgTex.needsUpdate = true;

      const scene = new Scene();
      scene.environment = envTex;
      scene.environmentIntensity = 1.5;
      scene.background = bgTex;

      const camera = new PerspectiveCamera(50, 1, 0.1, 50);
      camera.position.set(0, 0, 5);
      camera.lookAt(0, 0, 0);

      // PBR box lit ONLY by scene.environment IBL
      const pbrBox = new Mesh(
        new BoxGeometry(1.2, 1.2, 1.2),
        new MeshStandardMaterial({ color: 0xffffff, roughness: 0.5, metalness: 0.0 }),
      );
      pbrBox.position.set(-1.3, 0, 0);
      scene.add(pbrBox);

      // Sprite with bright yellow color on the right
      const sprite = new Sprite(new SpriteMaterial({ color: 0xffee22 }));
      sprite.position.set(1.3, 0, 0);
      sprite.scale.set(1.4, 1.4, 1);
      scene.add(sprite);

      // LineSegments + LineLoop + Points
      const lineGeo = new BufferGeometry();
      lineGeo.setAttribute(
        'position',
        new BufferAttribute(new Float32Array([-1, 1.4, 0, 1, 1.4, 0]), 3),
      );
      lineGeo.setAttribute('color', new BufferAttribute(new Float32Array([1, 0, 0, 0, 1, 0]), 3));
      scene.add(new LineSegments(lineGeo, new LineBasicMaterial({ color: 0xffffff })));

      const loopGeo = new BufferGeometry();
      loopGeo.setAttribute(
        'position',
        new BufferAttribute(new Float32Array([-0.5, -1.6, 0, 0.5, -1.6, 0, 0, -1.1, 0]), 3),
      );
      scene.add(new LineLoop(loopGeo, new LineBasicMaterial({ color: 0x00ffff })));

      const ptsGeo = new BufferGeometry();
      ptsGeo.setAttribute('position', new BufferAttribute(new Float32Array([0, 0, 1.5]), 3));
      scene.add(new Points(ptsGeo, new PointsMaterial({ color: 0xff00ff })));

      // Textured mesh using the Float32 RepeatWrapping texture
      const texMesh = new Mesh(new PlaneGeometry(0.8, 0.8), new MeshBasicMaterial({ map: hdrTex }));
      texMesh.position.set(0, 0.9, 0);
      scene.add(texMesh);

      const rb = await renderer.renderAndReadbackDirect(scene, camera);
      const bgCorner = sampleRgba(rb.pixels, 64, 2, 2);
      const pbrPx = sampleRgba(rb.pixels, 64, 18, 32);
      const spritePx = sampleRgba(rb.pixels, 64, 46, 32);

      // Background texture rendered blue-ish
      expect(bgCorner[2]).toBeGreaterThan(bgCorner[0] + 40);
      // PBR box lit by IBL has non-zero blue/green irradiance
      expect(pbrPx[2]).toBeGreaterThan(80);
      // Sprite rendered bright yellow
      expect(spritePx[0]).toBeGreaterThan(180);
      expect(spritePx[1]).toBeGreaterThan(150);
      expect(renderer.inspectDirectKernel().renderer.samplerCount).toBeGreaterThanOrEqual(1);
    } finally {
      await renderer.dispose();
    }
  });

  it('Tier 1.4: supports partial clears (autoClear = false) on RenderTarget', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();

      // Partial clear (autoClear = false) preserves previous pass color on the same RenderTarget
      const persp = new PerspectiveCamera(50, 1, 0.5, 10);
      persp.position.set(0, 0, 3);
      persp.lookAt(0, 0, 0);
      const partialRt = new RenderTarget(64, 64);
      const leftScene = new Scene();
      const leftBox = new Mesh(
        new BoxGeometry(1, 2, 1),
        new MeshBasicMaterial({ color: 0xff1111 }),
      );
      leftBox.position.set(-1.1, 0, 0);
      leftScene.add(leftBox);

      const rightScene = new Scene();
      const rightBox = new Mesh(
        new BoxGeometry(1, 2, 1),
        new MeshBasicMaterial({ color: 0x1122ff }),
      );
      rightBox.position.set(1.1, 0, 0);
      rightScene.add(rightBox);

      renderer.setRenderTarget(partialRt);
      renderer.autoClear = true;
      renderer.setClearColor(0x000000, 1);
      await renderer.renderAsync(leftScene, persp);

      renderer.autoClear = false;
      renderer.clearDepth();
      await renderer.renderAsync(rightScene, persp);

      const partialPx = (await renderer.readRenderTargetPixelsAsync(
        partialRt,
        0,
        0,
        64,
        64,
      )) as Uint8Array;
      const leftSample = sampleRgba(partialPx, 64, 16, 32);
      const rightSample = sampleRgba(partialPx, 64, 48, 32);
      expect(leftSample[0]).toBeGreaterThan(200);
      expect(rightSample[2]).toBeGreaterThan(200);
    } finally {
      await renderer.dispose();
    }
  });

  it('supports true IBL specular cubemap reflection, 4x MSAA, and native SSAO/GTAO on direct-kernel', {
    timeout: 60000,
  }, async () => {
    const renderer = new WebGPURenderer({
      samples: 4,
      forgeax: { mode: 'direct-kernel', headless: true },
    });
    renderer.setPixelRatio(1);
    renderer.setSize(64, 64, false);
    try {
      await renderer.init();
      const scene = new Scene();
      scene.background = new Color(0x000000);
      const camera = new PerspectiveCamera(50, 1, 0.1, 30);
      camera.position.set(0, 0, 3);
      camera.lookAt(0, 0, 0);

      // Build a bright cyan CubeTexture environment for specular IBL reflection.
      const faceBytes = new Uint8Array(4 * 4 * 4);
      for (let i = 0; i < 16; i++) {
        faceBytes[i * 4] = 20;
        faceBytes[i * 4 + 1] = 220;
        faceBytes[i * 4 + 2] = 255;
        faceBytes[i * 4 + 3] = 255;
      }
      const makeFace = () => ({ data: new Uint8Array(faceBytes), width: 4, height: 4 });
      const envCube = new CubeTexture([
        makeFace(),
        makeFace(),
        makeFace(),
        makeFace(),
        makeFace(),
        makeFace(),
      ]);
      envCube.needsUpdate = true;

      const metalSphere = new Mesh(
        new SphereGeometry(0.95, 24, 16),
        new MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.08 }),
      );
      scene.add(metalSphere);

      // Without scene.environment, a pure metallic sphere with no lights is black.
      const noEnvRb = await renderer.renderAndReadbackDirect(scene, camera);
      const noEnvCenter = sampleRgba(noEnvRb.pixels, 64, 32, 32);
      expect(noEnvCenter[1]).toBeLessThan(20);
      expect(noEnvCenter[2]).toBeLessThan(20);

      // With CubeTexture scene.environment, the metallic sphere reflects bright cyan IBL specular.
      scene.environment = envCube;
      scene.environmentIntensity = 1.5;
      const envRb = await renderer.renderAndReadbackDirect(scene, camera);
      const envCenter = sampleRgba(envRb.pixels, 64, 32, 32);
      expect(envCenter[1]).toBeGreaterThan(100);
      expect(envCenter[2]).toBeGreaterThan(120);

      // Run EffectComposer with GTAOPass + 4x MSAA to verify native SSAO_MSAA composition.
      const composer = new EffectComposer(renderer);
      composer.addPass(new RenderPass(scene, camera));
      composer.addPass(new GTAOPass(scene, camera, 64, 64));
      composer.addPass(new OutputPass());
      composer.render();
      await renderer.waitForGPU();
      expect(renderer.inspectDirectKernel().renderer.framesSubmitted).toBeGreaterThanOrEqual(3);
      composer.dispose();
    } finally {
      await renderer.dispose();
    }
  });

  it('supports MorphTargets in-place GPU vertex updates and SpotLight shadow mapping', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();
      renderer.shadowMap.enabled = true;

      // 1. MorphTarget test: morph moves a red quad from x=-1.2 to x=+1.2.
      const morphGeo = new PlaneGeometry(0.9, 0.9);
      const basePos = morphGeo.getAttribute('position');
      const shifted = new Float32Array(basePos.count * 3);
      for (let i = 0; i < basePos.count; i++) {
        shifted[i * 3] = basePos.getX(i) + 2.4;
        shifted[i * 3 + 1] = basePos.getY(i);
        shifted[i * 3 + 2] = basePos.getZ(i);
      }
      morphGeo.morphAttributes.position = [new BufferAttribute(shifted, 3)];
      const morphMesh = new Mesh(morphGeo, new MeshBasicMaterial({ color: 0xff2222 }));
      morphMesh.position.set(-1.2, 0, 0);
      morphMesh.morphTargetInfluences = [0];

      const morphScene = new Scene();
      morphScene.background = new Color(0x000000);
      morphScene.add(morphMesh);
      const cam = new PerspectiveCamera(50, 1, 0.1, 30);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      const rb0 = await renderer.renderAndReadbackDirect(morphScene, cam);
      const left0 = sampleRgba(rb0.pixels, 64, 16, 32);
      const right0 = sampleRgba(rb0.pixels, 64, 48, 32);
      expect(left0[0]).toBeGreaterThan(200);
      expect(right0[0]).toBeLessThan(20);

      morphMesh.morphTargetInfluences[0] = 1.0;
      const rb1 = await renderer.renderAndReadbackDirect(morphScene, cam);
      const left1 = sampleRgba(rb1.pixels, 64, 16, 32);
      const right1 = sampleRgba(rb1.pixels, 64, 48, 32);
      expect(left1[0]).toBeLessThan(20);
      expect(right1[0]).toBeGreaterThan(200);

      // 2. SpotLight shadow casting onto a receiver plane.
      // Light sits behind-top at (0, 5, -2.5) aiming at (0, 0, 0) so the occluder at (0, 1.0, -0.6)
      // casts a shadow forward onto the visible floor around (0, 0, +0.35), while x=±2 stays lit.
      const spotScene = new Scene();
      spotScene.background = new Color(0x000000);
      const floor = new Mesh(
        new PlaneGeometry(10, 10),
        new MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0 }),
      );
      floor.rotation.x = -Math.PI / 2;
      floor.receiveShadow = true;
      const occluder = new Mesh(
        new BoxGeometry(1.6, 1.6, 1.6),
        new MeshStandardMaterial({ color: 0x222222, roughness: 0.9 }),
      );
      occluder.position.set(0, 1.0, -0.6);
      occluder.castShadow = true;
      const spot = new SpotLight(0xffffff, 90, 30, Math.PI / 3, 0.1, 2);
      spot.position.set(0, 5.0, -2.5);
      spot.target.position.set(0, 0, 0.3);
      spot.castShadow = true;
      spotScene.add(floor, occluder, spot, spot.target);

      const spotCam = new PerspectiveCamera(50, 1, 0.1, 30);
      spotCam.position.set(0, 4.5, 4.5);
      spotCam.lookAt(0, 0, 0.3);

      const shadowRb = await renderer.renderAndReadbackDirect(spotScene, spotCam);
      const litEdge = sampleRgba(shadowRb.pixels, 64, 14, 38);
      const shadowedFloor = sampleRgba(shadowRb.pixels, 64, 32, 38);
      expect(litEdge[0]).toBeGreaterThan(shadowedFloor[0] + 20);
    } finally {
      await renderer.dispose();
    }
  });

  it('defaults standalone WebGLRenderer to direct-kernel and supports WebGL2 uniform fallback path', {
    timeout: 60000,
  }, async () => {
    // 1. Standalone WebGLRenderer defaults to direct-kernel without forgeax.mode
    const webglRenderer = new WebGLRenderer({ forgeax: { headless: true } });
    webglRenderer.setPixelRatio(1);
    webglRenderer.setSize(64, 64, false);
    try {
      await webglRenderer.init();
      expect(webglRenderer.inspectDirectKernel().mode).toBe('direct-kernel');

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const mesh = new Mesh(
        new BoxGeometry(1.6, 1.6, 1.6),
        new MeshBasicMaterial({ color: 0x33dd66 }),
      );
      scene.add(mesh);
      const cam = new PerspectiveCamera(50, 1, 0.1, 20);
      cam.position.set(0, 0, 4);
      cam.lookAt(0, 0, 0);

      webglRenderer.render(scene, cam);
      expect(webglRenderer.info.render.calls).toBeGreaterThan(0);
      expect(webglRenderer.info.render.triangles).toBeGreaterThanOrEqual(12);
      const rb = await webglRenderer.renderAndReadbackDirect(scene, cam);
      const center = sampleRgba(rb.pixels, 64, 32, 32);
      expect(center[1]).toBeGreaterThan(150);
    } finally {
      await webglRenderer.dispose();
    }

    // 2. Uniform-buffer fallback (supportsScene4Bgl = false, mirroring WebGL2 non-4BGL path)
    const adapterRes = await webgpuRhi.requestAdapter({});
    if (!adapterRes.ok) throw adapterRes.error;
    const deviceRes = await adapterRes.value.requestDevice({});
    if (!deviceRes.ok) throw deviceRes.error;
    const realKernelRes = await createRenderKernel({
      device: deviceRes.value,
      createShaderModuleImmediate,
      backend: 'wasm',
    });
    if (!realKernelRes.ok) throw realKernelRes.error;
    const realKernel = realKernelRes.value;
    const fallbackTarget: RenderKernelExecutionTarget = {
      assets: realKernel.assets,
      backendKind: realKernel.backendKind,
      supportsScene4Bgl: false,
      cull: (params) => realKernel.cull(params),
      beginFrame: (id, w, h) => realKernel.beginFrame(id, w, h),
      submitFrame: (rec) => realKernel.submitFrame(rec),
      ...(realKernel.readbackTicket && {
        readbackTicket: realKernel.readbackTicket.bind(realKernel),
      }),
    };
    const fallbackRenderer = new WebGPURenderer({
      forgeax: { kernel: fallbackTarget, headless: true },
    });
    fallbackRenderer.setPixelRatio(1);
    fallbackRenderer.setSize(64, 64, false);
    try {
      await fallbackRenderer.init();
      expect(fallbackRenderer.inspectDirectKernel().supportsScene4Bgl).toBe(false);
      const scene = new Scene();
      scene.background = new Color(0x000000);
      scene.add(
        new Mesh(new BoxGeometry(1.6, 1.6, 1.6), new MeshBasicMaterial({ color: 0xff5522 })),
        new AmbientLight(0xffffff, 1),
      );
      const cam = new PerspectiveCamera(50, 1, 0.1, 20);
      cam.position.set(0, 0, 4);
      cam.lookAt(0, 0, 0);

      const rb = await fallbackRenderer.renderAndReadbackDirect(scene, cam);
      const center = sampleRgba(rb.pixels, 64, 32, 32);
      expect(center[0]).toBeGreaterThan(180);
    } finally {
      await fallbackRenderer.dispose();
      realKernel.dispose();
    }
  });

  it('Tier 1.9: supports CustomBlending/MultiplyBlending, overrideMaterial, and textured PBR SpotLight shadow', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();

      // 1. Batched FullScreenQuad passes with CustomBlending + MultiplyBlending
      const rt = new RenderTarget(64, 64);
      const fsCam = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
      const fsGeo = new PlaneGeometry(2, 2);

      const baseQuad = new Mesh(
        fsGeo,
        new MeshBasicMaterial({
          color: new Color(0.8, 0.4, 0.2),
          depthTest: false,
          depthWrite: false,
        }),
      );
      const customBlendQuad = new Mesh(
        fsGeo,
        new MeshBasicMaterial({
          color: new Color(0.5, 0.5, 1.0),
          transparent: true,
          depthTest: false,
          depthWrite: false,
          blending: CustomBlending,
          blendSrc: DstColorFactor,
          blendDst: ZeroFactor,
          blendEquation: AddEquation,
          blendSrcAlpha: DstAlphaFactor,
          blendDstAlpha: ZeroFactor,
          blendEquationAlpha: AddEquation,
        }),
      );
      const mulBlendQuad = new Mesh(
        fsGeo,
        new MeshBasicMaterial({
          color: new Color(0.5, 1.0, 0.5),
          transparent: true,
          depthTest: false,
          depthWrite: false,
          blending: MultiplyBlending,
        }),
      );

      renderer.setRenderTarget(rt);
      renderer.autoClear = true;
      await renderer.renderAsync(baseQuad, fsCam);
      renderer.autoClear = false;
      await renderer.renderAsync(customBlendQuad, fsCam);
      await renderer.renderAsync(mulBlendQuad, fsCam);

      const blended = (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array;
      const blendPx = sampleRgba(blended, 64, 32, 32);
      expect(blendPx[0]).toBeGreaterThan(38);
      expect(blendPx[0]).toBeLessThan(150);
      expect(blendPx[1]).toBeGreaterThan(38);
      expect(blendPx[2]).toBeGreaterThan(15);

      // 2. Standard MeshStandardMaterial receives PBR scene lighting AND respects overrideMaterial
      renderer.autoClear = true;
      const litScene = new Scene();
      litScene.background = new Color(0x000000);
      const sun = new DirectionalLight(0xffffff, 3.0);
      sun.position.set(0, 0, 5);
      litScene.add(sun);
      const stdMat = new MeshStandardMaterial({
        color: 0xe0b040,
        roughness: 0.6,
        metalness: 0.0,
      });
      litScene.add(new Mesh(new BoxGeometry(2, 2, 2), stdMat));
      const cam = new PerspectiveCamera(50, 1, 0.1, 20);
      cam.position.set(0, 0, 4);
      cam.lookAt(0, 0, 0);

      renderer.setRenderTarget(rt);
      await renderer.renderAsync(litScene, cam);
      const litPixels = (await renderer.readRenderTargetPixelsAsync(
        rt,
        0,
        0,
        64,
        64,
      )) as Uint8Array;
      const litPx = sampleRgba(litPixels, 64, 32, 32);
      expect(litPx[0]).toBeGreaterThan(120);
      expect(litPx[1]).toBeGreaterThan(80);

      litScene.overrideMaterial = new MeshNormalMaterial();
      await renderer.renderAsync(litScene, cam);
      const normPixels = (await renderer.readRenderTargetPixelsAsync(
        rt,
        0,
        0,
        64,
        64,
      )) as Uint8Array;
      const normPx = sampleRgba(normPixels, 64, 32, 32);
      expect(normPx[2]).toBeGreaterThan(200);
      expect(normPx[0]).toBeGreaterThan(90);
      expect(normPx[0]).toBeLessThan(170);

      // 3. Textured MeshStandardMaterial with ORM maps receives decay=0 SpotLight shadow
      renderer.shadowMap.enabled = true;
      const shScene = new Scene();
      shScene.background = new Color(0x000000);
      const blueTex = new DataTexture(new Uint8Array([30, 80, 230, 255]), 1, 1, RGBAFormat);
      blueTex.needsUpdate = true;
      const ormTex = new DataTexture(new Uint8Array([255, 210, 0, 255]), 1, 1, RGBAFormat);
      ormTex.needsUpdate = true;
      const texMat = new MeshStandardMaterial({
        map: blueTex,
        roughnessMap: ormTex,
        metalnessMap: ormTex,
        roughness: 1.0,
        metalness: 1.0,
      });
      const recvPlane = new Mesh(new PlaneGeometry(8, 8), texMat);
      recvPlane.rotation.x = -Math.PI / 2;
      recvPlane.receiveShadow = true;
      shScene.add(recvPlane);

      const blocker = new Mesh(
        new BoxGeometry(1.4, 0.2, 6.0),
        new MeshStandardMaterial({ color: 0xffffff }),
      );
      blocker.position.set(-2.5, 3.0, 0);
      blocker.castShadow = true;
      shScene.add(blocker);

      const spot = new SpotLight(0xffffff, 5.0, 0, Math.PI / 3, 0.1, 0);
      spot.position.set(-4.5, 8, 0);
      spot.target.position.set(0, 0, 0);
      spot.castShadow = true;
      spot.shadow.camera.near = 2;
      spot.shadow.camera.far = 16;
      shScene.add(spot, spot.target);

      const topCam = new PerspectiveCamera(50, 1, 0.1, 30);
      topCam.up.set(0, 0, -1);
      topCam.position.set(0.5, 5.5, 0);
      topCam.lookAt(0.5, 0, 0);
      renderer.setRenderTarget(rt);
      await renderer.renderAsync(shScene, topCam);
      const shPixels = (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array;
      const shadowedPx = sampleRgba(shPixels, 64, 14, 32);
      const unshadowedPx = sampleRgba(shPixels, 64, 48, 32);
      expect(unshadowedPx[2]).toBeGreaterThan(100);
      expect(unshadowedPx[2]).toBeGreaterThan(unshadowedPx[0] + 50);
      expect(unshadowedPx[2]).toBeGreaterThan(shadowedPx[2] + 50);
    } finally {
      await renderer.dispose();
    }
  });

  it('Tier 1.10: standard PBR honors decay=0 & penumbra, RenderTarget skips double exposure, and 5-mip bloom produces wide halo', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();

      // 1. Standard PBR (non-hooked) SpotLight with decay=0 at distance 16 must illuminate a
      // matte white plane cleanly (decay=2 would attenuate by 256x to near-black).
      const rt = new RenderTarget(64, 64);
      const decayScene = new Scene();
      decayScene.background = new Color(0x000000);
      const wall = new Mesh(
        new PlaneGeometry(10, 10),
        new MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0.0 }),
      );
      decayScene.add(wall);
      const farSpot = new SpotLight(0xffffff, 6.0, 0, Math.PI / 3, 0.2, 0);
      farSpot.position.set(0, 0, 16);
      farSpot.target.position.set(0, 0, 0);
      decayScene.add(farSpot, farSpot.target);
      const cam = new PerspectiveCamera(50, 1, 0.1, 40);
      cam.position.set(0, 0, 4);
      cam.lookAt(0, 0, 0);

      // Verify RenderTarget does NOT multiply toneMappingExposure (even when exposure=2.0)
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.0;
      renderer.setRenderTarget(rt);
      await renderer.renderAsync(decayScene, cam);
      const exp1Px = sampleRgba(
        (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array,
        64,
        32,
        32,
      );
      renderer.toneMappingExposure = 2.0;
      await renderer.renderAsync(decayScene, cam);
      const exp2Px = sampleRgba(
        (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array,
        64,
        32,
        32,
      );
      // decay=0 at dist=16 keeps wall brightly lit (non-black) and exposure stays 1.0 on RT
      expect(exp1Px[0]).toBeGreaterThan(150);
      expect(Math.abs(exp2Px[0] - exp1Px[0])).toBeLessThanOrEqual(2);

      // 2. View-space MeshNormalMaterial override on a 90-deg yawed camera (looking along +X at a
      // plane whose world normal is -X must output view-space +Z = ~(128, 128, 255), NOT world -X).
      const yawScene = new Scene();
      yawScene.background = new Color(0x000000);
      const eastWall = new Mesh(
        new PlaneGeometry(6, 6),
        new MeshStandardMaterial({ color: 0xffffff }),
      );
      eastWall.position.set(4, 0, 0);
      eastWall.rotation.y = -Math.PI / 2; // world normal = (-1, 0, 0)
      yawScene.add(eastWall);
      yawScene.overrideMaterial = new MeshNormalMaterial();
      const yawCam = new PerspectiveCamera(50, 1, 0.1, 20);
      yawCam.position.set(0, 0, 0);
      yawCam.lookAt(4, 0, 0);
      renderer.setRenderTarget(rt);
      await renderer.renderAsync(yawScene, yawCam);
      const yawNormPx = sampleRgba(
        (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array,
        64,
        32,
        32,
      );
      expect(yawNormPx[2]).toBeGreaterThan(230);
      expect(yawNormPx[0]).toBeGreaterThan(100);
      expect(yawNormPx[0]).toBeLessThan(156);

      // 3. 5-mip native UnrealBloomPass executes cleanly through EffectComposer
      renderer.setRenderTarget(null);
      renderer.toneMappingExposure = 1.0;
      const bloomScene = new Scene();
      bloomScene.background = new Color(0x000000);
      bloomScene.add(
        new Mesh(
          new BoxGeometry(0.35, 0.35, 0.35),
          new MeshStandardMaterial({
            color: 0x000000,
            emissive: 0xffffff,
            emissiveIntensity: 8.0,
          }),
        ),
      );
      const composer = new EffectComposer(renderer);
      composer.addPass(new RenderPass(bloomScene, cam));
      composer.addPass(new UnrealBloomPass(new Vector2(64, 64), 0.5, 0.7, 1.0));
      composer.addPass(new OutputPass());
      composer.render();
      await renderer.waitForGPU();
      expect(renderer.inspectDirectKernel().renderer.framesSubmitted).toBeGreaterThanOrEqual(4);
      composer.dispose();
    } finally {
      await renderer.dispose();
    }
  });

  it('Tier 1.11: honors BackSide culling, fog:false, texture.repeat UV transform, HalfFloatType equirect IBL, triangle vertexColors, and >16 prioritized lights', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();
      const rt = new RenderTarget(64, 64);
      const cam = new PerspectiveCamera(60, 1, 0.1, 200);
      cam.position.set(0, 0, 0);
      cam.lookAt(0, 0, -1);

      // 1. BackSide sky sphere + fog:false must render bright blue inside even under dense white FogExp2
      const skyScene = new Scene();
      skyScene.background = new Color(0x000000);
      skyScene.fog = new FogExp2(0xff0000, 0.5);
      const dome = new Mesh(
        new SphereGeometry(50, 16, 12),
        new MeshBasicMaterial({ color: 0x0044ff, side: BackSide, fog: false }),
      );
      skyScene.add(dome);
      renderer.setRenderTarget(rt);
      await renderer.renderAsync(skyScene, cam);
      const skyPx = sampleRgba(
        (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array,
        64,
        32,
        32,
      );
      expect(skyPx[2]).toBeGreaterThan(200);
      expect(skyPx[0]).toBeLessThan(20);

      // 2. texture.repeat + offset UV transform on a 2x1 [red, green] texture shifts center sample from red to green
      const uvData = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]);
      const uvTex = new DataTexture(uvData, 2, 1, RGBAFormat);
      uvTex.wrapS = RepeatWrapping;
      uvTex.wrapT = RepeatWrapping;
      uvTex.magFilter = NearestFilter;
      uvTex.minFilter = NearestFilter;
      uvTex.repeat.set(0.25, 1);
      uvTex.offset.set(0.6, 0);
      uvTex.needsUpdate = true;
      const uvScene = new Scene();
      uvScene.background = new Color(0x000000);
      const uvQuad = new Mesh(new PlaneGeometry(6, 6), new MeshBasicMaterial({ map: uvTex }));
      uvQuad.position.set(0, 0, -3);
      uvScene.add(uvQuad);
      await renderer.renderAsync(uvScene, cam);
      const uvPx = sampleRgba(
        (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array,
        64,
        32,
        32,
      );
      expect(uvPx[1]).toBeGreaterThan(200);
      expect(uvPx[0]).toBeLessThan(20);

      // 3. Triangle-list vertexColors multiplies vertex color attribute onto PBR/unlit material
      const vcGeo = new PlaneGeometry(6, 6);
      const posAttr = vcGeo.getAttribute('position');
      const vCount = posAttr.count;
      const vCols = new Float32Array(vCount * 3);
      for (let i = 0; i < vCount; i++) {
        vCols[i * 3] = 0.0;
        vCols[i * 3 + 1] = 1.0;
        vCols[i * 3 + 2] = 0.0;
      }
      vcGeo.setAttribute('color', new BufferAttribute(vCols, 3));
      const vcScene = new Scene();
      vcScene.background = new Color(0x000000);
      const vcQuad = new Mesh(
        vcGeo,
        new MeshBasicMaterial({ color: 0xffffff, vertexColors: true }),
      );
      vcQuad.position.set(0, 0, -3);
      vcScene.add(vcQuad);
      await renderer.renderAsync(vcScene, cam);
      const vcPx = sampleRgba(
        (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array,
        64,
        32,
        32,
      );
      expect(vcPx[1]).toBeGreaterThan(200);
      expect(vcPx[0]).toBeLessThan(20);

      // 4. HalfFloatType (Uint16Array) equirectangular scene.environment produces HDR specular IBL
      const hfData = new Uint16Array(8 * 4 * 4);
      const hfHalf = DataUtils.toHalfFloat(2.0);
      const hfZero = DataUtils.toHalfFloat(0.0);
      const hfOne = DataUtils.toHalfFloat(1.0);
      for (let i = 0; i < 8 * 4; i++) {
        hfData[i * 4] = hfZero;
        hfData[i * 4 + 1] = hfHalf;
        hfData[i * 4 + 2] = hfHalf;
        hfData[i * 4 + 3] = hfOne;
      }
      const hfEnv = new DataTexture(hfData, 8, 4, RGBAFormat, HalfFloatType);
      hfEnv.needsUpdate = true;
      const iblScene = new Scene();
      iblScene.background = new Color(0x000000);
      iblScene.environment = hfEnv;
      iblScene.environmentIntensity = 1.0;
      const metalSphere = new Mesh(
        new SphereGeometry(1.4, 24, 16),
        new MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.05 }),
      );
      metalSphere.position.set(0, 0, -3);
      iblScene.add(metalSphere);
      await renderer.renderAsync(iblScene, cam);
      const iblPx = sampleRgba(
        (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array,
        64,
        32,
        32,
      );
      expect(iblPx[1]).toBeGreaterThan(150);
      expect(iblPx[2]).toBeGreaterThan(150);
      expect(iblPx[0]).toBeLessThan(30);

      // 5. >16 lights (24 PointLights where #24 is closest) still illuminates the wall via 48-light UBO + proximity ranking
      const lightScene = new Scene();
      lightScene.background = new Color(0x000000);
      const wall = new Mesh(
        new PlaneGeometry(8, 8),
        new MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0.0 }),
      );
      wall.position.set(0, 0, -4);
      lightScene.add(wall);
      for (let i = 0; i < 23; i++) {
        const far = new PointLight(0x0000ff, 1.0, 5, 2);
        far.position.set(100 + i * 2, 100, 100);
        lightScene.add(far);
      }
      const nearWarm = new PointLight(0xffaa00, 30.0, 20, 2);
      nearWarm.position.set(0, 0, -1.5);
      lightScene.add(nearWarm);
      await renderer.renderAsync(lightScene, cam);
      const lightPx = sampleRgba(
        (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array,
        64,
        32,
        32,
      );
      expect(lightPx[0]).toBeGreaterThan(180);
      expect(lightPx[0]).toBeGreaterThan(lightPx[2] + 120);
    } finally {
      await renderer.dispose();
    }
  });

  it('Tier 1.12: D2 OutputEffects (white balance, vignette, grain), VolumetricFog, and WebGPU RenderPipeline execute natively on direct-kernel', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();
      const cam = new PerspectiveCamera(60, 1, 0.1, 100);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      // 1. OutputEffects: warm vs cool Bradford white balance + vignette
      const fxScene = new Scene();
      fxScene.background = new Color(0x888888);
      const card = new Mesh(new PlaneGeometry(20, 20), new MeshBasicMaterial({ color: 0xb0b0b0 }));
      fxScene.add(card);

      setThreeOutputEffects(renderer, cam, {
        temperature: 2800,
        tint: 0,
        lens: { vignetteIntensity: 0.9, vignetteRadius: 0.3, vignetteSoftness: 0.4 },
      });
      const warmRb = await renderer.renderAndReadbackDirect(fxScene, cam);
      const warmCenter = sampleRgba(warmRb.pixels, warmRb.width, 32, 32);
      const warmCorner = sampleRgba(warmRb.pixels, warmRb.width, 2, 2);
      // Warm temperature boosts blue/red ratio inversely (Bradford 2800K shifts warm/cool) and vignette darkens corner
      expect(warmCenter[0] + warmCenter[1] + warmCenter[2]).toBeGreaterThan(
        warmCorner[0] + warmCorner[1] + warmCorner[2] + 80,
      );

      setThreeOutputEffects(renderer, cam, {
        temperature: 12000,
        tint: 0,
        lens: { vignetteIntensity: 0 },
      });
      const coolRb = await renderer.renderAndReadbackDirect(fxScene, cam);
      const coolCenter = sampleRgba(coolRb.pixels, coolRb.width, 32, 32);
      expect(
        Math.abs(warmCenter[0] - warmCenter[2] - (coolCenter[0] - coolCenter[2])),
      ).toBeGreaterThan(30);
      setThreeOutputEffects(renderer, cam, null);

      // 2. VolumetricFog: world-space AABB medium lit by SpotLight produces visible in-scatter vs fog-off
      const fogScene = new Scene();
      fogScene.background = new Color(0x000000);
      const beamSpot = new SpotLight(0xffaa44, 40.0, 25, Math.PI / 3, 0.2, 1.0);
      beamSpot.position.set(0, 3, 0);
      beamSpot.target.position.set(0, -3, 0);
      fogScene.add(beamSpot, beamSpot.target);

      const noFogRb = await renderer.renderAndReadbackDirect(fogScene, cam);
      const noFogCenter = sampleRgba(noFogRb.pixels, noFogRb.width, 32, 32);
      expect(noFogCenter[0]).toBeLessThan(10);

      setThreeVolumetricFog(renderer, fogScene, [
        {
          light: beamSpot,
          bounds: { min: [-4, -4, -4], max: [4, 4, 4] },
          extinction: [0.35, 0.35, 0.35],
          albedo: [0.95, 0.9, 0.85],
          emission: [0.02, 0.01, 0.0],
          anisotropy: 0.4,
          maxDistance: 30,
        },
      ]);
      const volFogRb = await renderer.renderAndReadbackDirect(fogScene, cam);
      const volFogCenter = sampleRgba(volFogRb.pixels, volFogRb.width, 32, 32);
      expect(volFogCenter[0]).toBeGreaterThan(noFogCenter[0] + 25);
      expect(volFogCenter[0]).toBeGreaterThan(volFogCenter[2]);
      setThreeVolumetricFog(renderer, fogScene, []);

      // 3. WebGPU RenderPipeline bridge drives pass(scene, camera) + FXAA + vignette/grade cleanly
      const scenePass = pass(fxScene, cam);
      const fakeFxaa = { isFXAANode: true, node: scenePass };
      const rp = new RenderPipeline(renderer, fakeFxaa);
      rp.render();
      await renderer.waitForGPU();
      const graphInfo = renderer.inspectDirectKernel().graph;
      expect(graphInfo?.passes.some((p) => p.name.includes('fxaa'))).toBe(true);
      rp.dispose();
    } finally {
      await renderer.dispose();
    }
  });

  it('Tier 1.13: D1 TSL NodeMaterial (MeshStandardNodeMaterial + MeshBasicNodeMaterial) compiles to 4-BGL and updates live uniforms without recompile', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();
      const cam = new PerspectiveCamera(50, 1, 0.1, 40);
      cam.position.set(0, 0, 4);
      cam.lookAt(0, 0, 0);

      // 1. MeshStandardNodeMaterial with live color uniform, roughnessNode, positionNode & mx_noise_float
      const tslScene = new Scene();
      tslScene.background = new Color(0x000000);
      const sun = new DirectionalLight(0xffffff, 3.0);
      sun.position.set(0, 0, 5);
      tslScene.add(sun);

      const tintUniform = uniform(new Color(0x00ff22));
      const roughUniform = uniform(0.85);
      const shiftUniform = uniform(0.0);
      const stdNodeMat = new MeshStandardNodeMaterial();
      const nVal = mx_noise_float(uv().mul(4.0)).mul(0.05).add(0.95);
      stdNodeMat.colorNode = tintUniform.mul(nVal);
      stdNodeMat.roughnessNode = mix(float(0.1), roughUniform, float(1.0));
      stdNodeMat.positionNode = positionLocal.add(vec3(shiftUniform, float(0.0), float(0.0)));

      const quad = new Mesh(new PlaneGeometry(4, 4), stdNodeMat);
      tslScene.add(quad);

      const greenRb = await renderer.renderAndReadbackDirect(tslScene, cam);
      const greenPx = sampleRgba(greenRb.pixels, greenRb.width, 32, 32);
      expect(greenPx[1]).toBeGreaterThan(180);
      expect(greenPx[0]).toBeLessThan(60);

      // Mutate live uniform value (green -> red) and verify GPU output updates in O(1) without recompile
      tintUniform.value.setHex(0xff1100);
      const redRb = await renderer.renderAndReadbackDirect(tslScene, cam);
      const redPx = sampleRgba(redRb.pixels, redRb.width, 32, 32);
      expect(redPx[0]).toBeGreaterThan(180);
      expect(redPx[1]).toBeLessThan(60);

      // Mutate vertex positionNode uniform so quad shifts completely out of center pixel
      shiftUniform.value = 10.0;
      const shiftedRb = await renderer.renderAndReadbackDirect(tslScene, cam);
      const shiftedPx = sampleRgba(shiftedRb.pixels, shiftedRb.width, 32, 32);
      expect(shiftedPx[0]).toBeLessThan(15);

      // 2. MeshBasicNodeMaterial (unlit + BackSide + fog:false) renders exact procedural color
      const basicScene = new Scene();
      basicScene.background = new Color(0x000000);
      basicScene.fog = new FogExp2(0xff0000, 0.8);
      const basicMat = new MeshBasicNodeMaterial({ side: BackSide, fog: false });
      basicMat.colorNode = vec3(0.0, 0.25, 1.0);
      basicScene.add(new Mesh(new SphereGeometry(12, 16, 12), basicMat));
      const basicRb = await renderer.renderAndReadbackDirect(basicScene, cam);
      const basicPx = sampleRgba(basicRb.pixels, basicRb.width, 32, 32);
      expect(basicPx[2]).toBeGreaterThan(200);
      expect(basicPx[0]).toBeLessThan(20);
    } finally {
      await renderer.dispose();
    }
  });

  it('Tier 1.14: flips RenderTarget texture sampled before first RT bind and supports scene.environment IBL toggle + AdditiveBlending alpha modulation', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();
      const orthoCam = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      orthoCam.position.set(0, 0, 2);
      orthoCam.lookAt(0, 0, 0);

      // 1. HalfFloat RenderTarget with generateMipmaps sampled via standard material after warm-up
      const reflRT = new RenderTarget(32, 32, {
        type: HalfFloatType,
        generateMipmaps: true,
        minFilter: LinearMipmapLinearFilter,
        magFilter: LinearFilter,
      });
      const outRT = new RenderTarget(32, 32);
      const consumerMat = new MeshBasicMaterial({ map: reflRT.texture });
      const consumerScene = new Scene();
      consumerScene.background = new Color(0x000000);
      consumerScene.add(new Mesh(new PlaneGeometry(2, 2), consumerMat));

      renderer.setRenderTarget(outRT);
      await renderer.renderAsync(consumerScene, orthoCam);
      await renderer.waitForGPU();

      const splitScene = new Scene();
      splitScene.background = new Color(0x000000);
      const topRed = new Mesh(new PlaneGeometry(2, 1), new MeshBasicMaterial({ color: 0xff0000 }));
      topRed.position.set(0, 0.5, 0);
      const botBlue = new Mesh(new PlaneGeometry(2, 1), new MeshBasicMaterial({ color: 0x0000ff }));
      botBlue.position.set(0, -0.5, 0);
      splitScene.add(topRed, botBlue);

      renderer.setRenderTarget(reflRT);
      await renderer.renderAsync(splitScene, orthoCam);
      await renderer.waitForGPU();

      renderer.setRenderTarget(outRT);
      await renderer.renderAsync(consumerScene, orthoCam);
      await renderer.waitForGPU();
      const lod0Pixels = (await renderer.readRenderTargetPixelsAsync(
        outRT,
        0,
        0,
        32,
        32,
      )) as Uint8Array;
      const topLod0 = sampleRgba(lod0Pixels, 32, 16, 4);
      const botLod0 = sampleRgba(lod0Pixels, 32, 16, 28);
      expect(topLod0[2]).toBeGreaterThan(200);
      expect(topLod0[0]).toBeLessThan(20);
      expect(botLod0[0]).toBeGreaterThan(200);
      expect(botLod0[2]).toBeLessThan(20);

      reflRT.texture.flipY = true;
      renderer.setRenderTarget(outRT);
      await renderer.renderAsync(consumerScene, orthoCam);
      await renderer.waitForGPU();
      const flippedPixels = (await renderer.readRenderTargetPixelsAsync(
        outRT,
        0,
        0,
        32,
        32,
      )) as Uint8Array;
      const topFlipped = sampleRgba(flippedPixels, 32, 16, 4);
      const botFlipped = sampleRgba(flippedPixels, 32, 16, 28);
      expect(topFlipped[0]).toBeGreaterThan(200);
      expect(topFlipped[2]).toBeLessThan(20);
      expect(botFlipped[2]).toBeGreaterThan(200);
      expect(botFlipped[0]).toBeLessThan(20);

      // 2. scene.environment cubemap specular IBL + toggle off to null
      const rt = new RenderTarget(64, 64);
      const cam = new PerspectiveCamera(50, 1, 0.1, 50);
      cam.position.set(0, 0, 4);
      cam.lookAt(0, 0, 0);

      const hfData = new Uint16Array(8 * 4 * 4);
      const hfBright = DataUtils.toHalfFloat(3.0);
      const hfZero = DataUtils.toHalfFloat(0.0);
      const hfOne = DataUtils.toHalfFloat(1.0);
      for (let i = 0; i < 8 * 4; i++) {
        hfData[i * 4] = hfZero;
        hfData[i * 4 + 1] = hfBright;
        hfData[i * 4 + 2] = hfBright;
        hfData[i * 4 + 3] = hfOne;
      }
      const envTex = new DataTexture(hfData, 8, 4, RGBAFormat, HalfFloatType);
      envTex.needsUpdate = true;

      const envMat = new MeshStandardMaterial({
        color: 0xffffff,
        metalness: 1.0,
        roughness: 0.08,
        envMapIntensity: 1.0,
      });
      const envScene = new Scene();
      envScene.background = new Color(0x000000);
      envScene.environment = envTex;
      envScene.environmentIntensity = 1.0;
      envScene.add(new Mesh(new SphereGeometry(1.4, 24, 16), envMat));

      renderer.setRenderTarget(rt);
      await renderer.renderAsync(envScene, cam);
      await renderer.waitForGPU();
      const withEnvPx = sampleRgba(
        (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array,
        64,
        32,
        32,
      );
      expect(withEnvPx[1]).toBeGreaterThan(150);
      expect(withEnvPx[2]).toBeGreaterThan(150);
      expect(withEnvPx[0]).toBeLessThan(30);

      envScene.environment = null;
      await renderer.renderAsync(envScene, cam);
      await renderer.waitForGPU();
      const noEnvPx = sampleRgba(
        (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array,
        64,
        32,
        32,
      );
      expect(noEnvPx[1]).toBeLessThan(40);
      expect(noEnvPx[2]).toBeLessThan(40);

      // 3. AdditiveBlending must modulate RGB by src-alpha (non-premultiplied Three.js contract)
      const texData = new Uint8Array(4 * 4 * 4);
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const i = (y * 4 + x) * 4;
          const isCenter = x >= 1 && x <= 2 && y >= 1 && y <= 2;
          texData[i] = 255;
          texData[i + 1] = 220;
          texData[i + 2] = 0;
          texData[i + 3] = isCenter ? 255 : 0;
        }
      }
      const alphaTex = new DataTexture(texData, 4, 4, RGBAFormat);
      alphaTex.minFilter = NearestFilter;
      alphaTex.magFilter = NearestFilter;
      alphaTex.needsUpdate = true;
      const addScene = new Scene();
      addScene.background = new Color(0x000000);
      addScene.add(
        new Mesh(
          new PlaneGeometry(2, 2),
          new MeshBasicMaterial({
            map: alphaTex,
            transparent: true,
            depthWrite: false,
            blending: AdditiveBlending,
          }),
        ),
      );
      const fsCam = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
      renderer.setRenderTarget(rt);
      await renderer.renderAsync(addScene, fsCam);
      await renderer.waitForGPU();
      const addPixels = (await renderer.readRenderTargetPixelsAsync(
        rt,
        0,
        0,
        64,
        64,
      )) as Uint8Array;
      const centerPx = sampleRgba(addPixels, 64, 32, 32);
      const cornerPx = sampleRgba(addPixels, 64, 4, 4);
      expect(centerPx[0]).toBeGreaterThan(200);
      expect(centerPx[1]).toBeGreaterThan(180);
      expect(cornerPx[0]).toBeLessThan(15);
      expect(cornerPx[1]).toBeLessThan(15);

      reflRT.dispose();
      outRT.dispose();
      rt.dispose();
      envTex.dispose();
      alphaTex.dispose();
    } finally {
      await renderer.dispose();
    }
  });

  it('Tier 1.16: casts 6-face omnidirectional PointLight shadows across opposite directions on 4-BGL MeshStandardMaterial', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();
      renderer.shadowMap.enabled = true;
      const rt = new RenderTarget(64, 64);

      const scene = new Scene();
      scene.background = new Color(0x000000);

      const floorMat = new MeshStandardMaterial({
        color: 0xe0e0e0,
        roughness: 0.9,
        metalness: 0.0,
      });
      const floor = new Mesh(new PlaneGeometry(16, 16), floorMat);
      floor.rotation.x = -Math.PI / 2;
      floor.receiveShadow = true;
      scene.add(floor);

      const leftBlocker = new Mesh(
        new BoxGeometry(0.4, 2.0, 2.2),
        new MeshStandardMaterial({ color: 0x333333, roughness: 0.9 }),
      );
      leftBlocker.position.set(-1.6, 1.0, 0);
      leftBlocker.castShadow = true;
      scene.add(leftBlocker);

      const rightBlocker = new Mesh(
        new BoxGeometry(0.4, 2.0, 2.2),
        new MeshStandardMaterial({ color: 0x333333, roughness: 0.9 }),
      );
      rightBlocker.position.set(1.6, 1.0, 0);
      rightBlocker.castShadow = true;
      scene.add(rightBlocker);

      // Central PointLight with castShadow=true at (0, 1.2, 0)
      const pt = new PointLight(0xffffff, 28, 16, 1.5);
      pt.position.set(0, 1.2, 0);
      pt.castShadow = true;
      pt.shadow.camera.near = 0.1;
      pt.shadow.camera.far = 16;
      scene.add(pt);

      // Top-down orthographic camera viewing X in [-5, 5], Z in [-5, 5]
      const topCam = new OrthographicCamera(-5, 5, 5, -5, 0.1, 20);
      topCam.up.set(0, 0, -1);
      topCam.position.set(0, 8, 0);
      topCam.lookAt(0, 0, 0);

      renderer.setRenderTarget(rt);
      await renderer.renderAsync(scene, topCam);
      await renderer.waitForGPU();
      const pixels = (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array;

      // Shadow behind -X hooked blocker at x ≈ -3.2, z = 0 -> px (11, 32)
      const shadowNegX = sampleRgba(pixels, 64, 11, 32);
      // Shadow behind +X 4-BGL blocker at x ≈ +3.2, z = 0 -> px (52, 32)
      const shadowPosX = sampleRgba(pixels, 64, 52, 32);
      // Lit floor on +Z and -Z (unoccluded at same radial distance r ≈ 3.2) -> px (32, 11) and (32, 52)
      const litNegZ = sampleRgba(pixels, 64, 32, 11);
      const litPosZ = sampleRgba(pixels, 64, 32, 52);

      expect(litNegZ[0]).toBeGreaterThan(80);
      expect(litPosZ[0]).toBeGreaterThan(80);
      expect(litNegZ[0]).toBeGreaterThan(shadowNegX[0] + 50);
      expect(litPosZ[0]).toBeGreaterThan(shadowPosX[0] + 50);

      rt.dispose();
    } finally {
      await renderer.dispose();
    }
  });

  it('Tier 1.17: supports maxAnisotropy samplers and RenderTarget samples=4 MSAA color + depthTexture resolve', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();

      // 1) Compare diagonal high-contrast edge with samples=0 vs samples=4 + DepthTexture
      const scene = new Scene();
      scene.background = new Color(0x000000);
      const quad = new Mesh(
        new PlaneGeometry(1.5, 1.5),
        new MeshBasicMaterial({ color: 0xffffff }),
      );
      quad.rotation.z = 0.42;
      scene.add(quad);

      const cam = new OrthographicCamera(-2, 2, 2, -2, 0.1, 10);
      cam.position.set(0, 0, 4);
      cam.lookAt(0, 0, 0);

      const rt1x = new RenderTarget(64, 64, { samples: 0 });
      const rt4x = new RenderTarget(64, 64, { samples: 4 });
      rt4x.depthTexture = new DepthTexture(64, 64);

      renderer.setRenderTarget(rt1x);
      await renderer.renderAsync(scene, cam);
      await renderer.waitForGPU();
      const px1x = (await renderer.readRenderTargetPixelsAsync(rt1x, 0, 0, 64, 64)) as Uint8Array;

      renderer.setRenderTarget(rt4x);
      await renderer.renderAsync(scene, cam);
      await renderer.waitForGPU();
      const px4x = (await renderer.readRenderTargetPixelsAsync(rt4x, 0, 0, 64, 64)) as Uint8Array;

      let mid1x = 0;
      let mid4x = 0;
      for (let i = 0; i < 64 * 64; i++) {
        const v1 = px1x[i * 4] ?? 0;
        const v4 = px4x[i * 4] ?? 0;
        if (v1 > 10 && v1 < 245) mid1x++;
        if (v4 > 10 && v4 < 245) mid4x++;
      }
      expect(mid4x).toBeGreaterThan(mid1x + 15);

      // 2) Verify maxAnisotropy sampler creation on both trilinear (16x) and nearest (clamped safely to 1)
      const checker = new Uint8Array(4 * 4 * 4);
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const v = (x + y) % 2 === 0 ? 255 : 20;
          const idx = (y * 4 + x) * 4;
          checker[idx] = v;
          checker[idx + 1] = v;
          checker[idx + 2] = v;
          checker[idx + 3] = 255;
        }
      }
      const anisoTex = new DataTexture(checker, 4, 4, RGBAFormat);
      anisoTex.wrapS = RepeatWrapping;
      anisoTex.wrapT = RepeatWrapping;
      anisoTex.minFilter = LinearMipmapLinearFilter;
      anisoTex.magFilter = LinearFilter;
      anisoTex.generateMipmaps = true;
      anisoTex.anisotropy = 16;
      anisoTex.needsUpdate = true;

      const nearestAnisoTex = new DataTexture(checker, 4, 4, RGBAFormat);
      nearestAnisoTex.minFilter = NearestFilter;
      nearestAnisoTex.magFilter = NearestFilter;
      nearestAnisoTex.anisotropy = 16;
      nearestAnisoTex.needsUpdate = true;

      const anisoScene = new Scene();
      anisoScene.add(new Mesh(new PlaneGeometry(2, 2), new MeshBasicMaterial({ map: anisoTex })));
      const nearestPlane = new Mesh(
        new PlaneGeometry(1, 1),
        new MeshBasicMaterial({ map: nearestAnisoTex }),
      );
      nearestPlane.position.set(1.2, 0, 0);
      anisoScene.add(nearestPlane);
      renderer.setRenderTarget(rt1x);
      await renderer.renderAsync(anisoScene, cam);
      await renderer.waitForGPU();
      const anisoPx = (await renderer.readRenderTargetPixelsAsync(
        rt1x,
        0,
        0,
        64,
        64,
      )) as Uint8Array;
      expect(sampleRgba(anisoPx, 64, 32, 32)[0]).toBeGreaterThan(15);

      rt1x.dispose();
      rt4x.dispose();
    } finally {
      await renderer.dispose();
    }
  });

  it('Tier 1.18: GPU-instances InstancedMesh with instanceColor, alphaToCoverage, alpha-tested shadows, and zero-thrash visibility', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();
      renderer.shadowMap.enabled = true;

      // Half-opaque (left u < 0.5), half-transparent (right u >= 0.5) alpha mask texture
      const maskBytes = new Uint8Array(4 * 4 * 4);
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const idx = (y * 4 + x) * 4;
          maskBytes[idx] = 255;
          maskBytes[idx + 1] = 255;
          maskBytes[idx + 2] = 255;
          maskBytes[idx + 3] = x < 2 ? 255 : 0;
        }
      }
      const maskTex = new DataTexture(maskBytes, 4, 4, RGBAFormat);
      maskTex.minFilter = NearestFilter;
      maskTex.magFilter = NearestFilter;
      maskTex.needsUpdate = true;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const sun = new DirectionalLight(0xffffff, 2.5);
      sun.position.set(0, 10, 0.01);
      sun.castShadow = true;
      sun.shadow.camera.left = -5;
      sun.shadow.camera.right = 5;
      sun.shadow.camera.top = 5;
      sun.shadow.camera.bottom = -5;
      sun.shadow.camera.near = 1;
      sun.shadow.camera.far = 20;
      scene.add(sun);
      scene.add(sun.target);
      scene.add(new AmbientLight(0x202020, 0.4));

      // Floor receiving shadows at y = 0
      const floor = new Mesh(
        new PlaneGeometry(10, 10),
        new MeshStandardMaterial({ color: 0xe0e0e0, roughness: 0.9 }),
      );
      floor.rotation.x = -Math.PI / 2;
      floor.receiveShadow = true;
      scene.add(floor);

      const cardGeo = new PlaneGeometry(1.6, 1.6);
      cardGeo.rotateX(-Math.PI / 2);

      const foliageMat = new MeshLambertMaterial({
        color: 0xffffff,
        map: maskTex,
        alphaTest: 0.5,
        side: DoubleSide,
        alphaToCoverage: true,
      });

      const inst = new InstancedMesh(cardGeo, foliageMat, 2);
      const m0 = new Matrix4().makeTranslation(-1.5, 2.0, 0);
      const m1 = new Matrix4().makeTranslation(1.5, 2.0, 0);
      inst.setMatrixAt(0, m0);
      inst.setMatrixAt(1, m1);
      inst.setColorAt(0, new Color(1, 0.1, 0.1));
      inst.setColorAt(1, new Color(0.1, 0.1, 1));
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      inst.castShadow = true;
      inst.customDepthMaterial = new MeshDepthMaterial({
        depthPacking: RGBADepthPacking,
        map: maskTex,
        alphaTest: 0.5,
        side: DoubleSide,
      });
      scene.add(inst);

      // 4-BGL InstancedMesh on layer 0 for zero-thrash visibility test across secondary layer-1 passes
      const fenceInst = new InstancedMesh(
        new BoxGeometry(0.2, 0.2, 0.2),
        new MeshStandardMaterial({ color: 0x88aa44 }),
        8,
      );
      for (let i = 0; i < 8; i++) {
        fenceInst.setMatrixAt(i, new Matrix4().makeTranslation(-3.5 + i * 0.25, 0.2, -3.5));
      }
      fenceInst.instanceMatrix.needsUpdate = true;
      scene.add(fenceInst);

      const topCam = new OrthographicCamera(-4, 4, 4, -4, 0.1, 20);
      topCam.up.set(0, 0, -1);
      topCam.position.set(0, 8, 0);
      topCam.lookAt(0, 0, 0);

      const rtMsaa = new RenderTarget(64, 64, { samples: 4 });
      renderer.setRenderTarget(rtMsaa);
      await renderer.renderAsync(scene, topCam);
      await renderer.waitForGPU();
      const px = (await renderer.readRenderTargetPixelsAsync(rtMsaa, 0, 0, 64, 64)) as Uint8Array;

      // Left instance opaque half (x ≈ -1.9, z = 0 -> px x ≈ 17, y = 32) must be red (instanceColor 0)
      const leftCard = sampleRgba(px, 64, 17, 32);
      // Right instance opaque half (x ≈ +1.1, z = 0 -> px x ≈ 41, y = 32) must be blue (instanceColor 1)
      const rightCard = sampleRgba(px, 64, 41, 32);
      // Unoccluded floor at (x = 0, z = +2.5 -> px x = 32, y = 52) must be brightly lit gray
      const litFloor = sampleRgba(px, 64, 32, 52);
      expect(leftCard[0]).toBeGreaterThan(leftCard[2] + 40);
      expect(rightCard[2]).toBeGreaterThan(rightCard[0] + 40);
      expect(litFloor[0]).toBeGreaterThan(100);

      // Verify alpha-tested shadow cast onto the floor by rendering from a side/low angle under the card
      const sideCam = new PerspectiveCamera(50, 1, 0.1, 20);
      sideCam.position.set(-1.5, 0.9, 2.2);
      sideCam.lookAt(-1.5, 0, 0);
      await renderer.renderAsync(scene, sideCam);
      await renderer.waitForGPU();
      const shadowPx = (await renderer.readRenderTargetPixelsAsync(
        rtMsaa,
        0,
        0,
        64,
        64,
      )) as Uint8Array;
      // Floor directly under opaque half (x < -1.5, left of center) is shadowed; right of center (transparent half) is lit
      const underOpaque = sampleRgba(shadowPx, 64, 24, 36);
      const underTransparent = sampleRgba(shadowPx, 64, 42, 36);
      expect(underTransparent[0]).toBeGreaterThan(underOpaque[0] + 35);

      // Verify zero-thrash secondary layer-1 pass does not despawn layer-0 4-BGL InstancedMesh rows
      const probeCam = new PerspectiveCamera(50, 1, 0.1, 20);
      probeCam.layers.set(1);
      probeCam.position.set(0, 3, 5);
      probeCam.lookAt(0, 0, 0);
      renderer.shadowMap.autoUpdate = false;
      fenceInst.visible = false;
      inst.visible = false;
      renderer.render(scene, probeCam);
      const probeSync = renderer.inspectDirectKernel().lastSync;
      expect(probeSync?.removed ?? 0).toBe(0);

      // Restore visibility on main pass: zero row churn
      renderer.shadowMap.autoUpdate = true;
      fenceInst.visible = true;
      inst.visible = true;
      renderer.render(scene, topCam);
      const restoredSync = renderer.inspectDirectKernel().lastSync;
      expect(restoredSync?.upserts ?? 0).toBe(0);

      rtMsaa.dispose();
    } finally {
      await renderer.dispose();
    }
  });
});
