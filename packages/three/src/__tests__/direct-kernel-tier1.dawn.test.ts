import {
  AddEquation,
  AmbientLight,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  ClippingGroup,
  Color,
  CubeTexture,
  CustomBlending,
  DataTexture,
  DepthTexture,
  DirectionalLight,
  DstAlphaFactor,
  DstColorFactor,
  FloatType,
  GLSL3,
  LineBasicMaterial,
  LineLoop,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  MeshNormalMaterial,
  MeshStandardMaterial,
  MultiplyBlending,
  NearestFilter,
  OrthographicCamera,
  PerspectiveCamera,
  Plane,
  PlaneGeometry,
  Points,
  PointsMaterial,
  RenderTarget,
  RepeatWrapping,
  RGBAFormat,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  SpotLight,
  Sprite,
  SpriteMaterial,
  Vector3,
  WebGLRenderer,
  WebGPURenderer,
  ZeroFactor,
} from '@forgeax/engine/three';
import { EffectComposer } from '@forgeax/engine/three/addons/postprocessing/EffectComposer.js';
import { GTAOPass } from '@forgeax/engine/three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from '@forgeax/engine/three/addons/postprocessing/OutputPass.js';
import { RenderPass } from '@forgeax/engine/three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from '@forgeax/engine/three/addons/postprocessing/ShaderPass.js';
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
  it('Tier 1.1: renders 3D ShaderMaterial, multi-pass RenderTarget chain, overrideMaterial, and ClippingGroup', {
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

      // Pass 2: sample rtA.texture in a custom GLSL ShaderMaterial that swizzles G->R and tints blue
      const rtB = new RenderTarget(64, 64);
      const sceneB = new Scene();
      const ortho = new OrthographicCamera(-1, 1, 1, -1, 0, 10);
      ortho.position.z = 1;
      const customMat = new ShaderMaterial({
        uniforms: {
          tSource: { value: rtA.texture },
          uBoost: { value: new Vector3(1.0, 0.0, 0.5) },
        },
        vertexShader: `
          varying vec2 vUv;
          void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          uniform sampler2D tSource;
          uniform vec3 uBoost;
          varying vec2 vUv;
          void main() {
            vec4 src = texture2D(tSource, vUv);
            gl_FragColor = vec4(src.g * uBoost.x, 0.0, src.g * uBoost.z, 1.0);
          }
        `,
      });
      sceneB.add(new Mesh(new PlaneGeometry(2, 2), customMat));

      renderer.setRenderTarget(rtB);
      await renderer.renderAsync(sceneB, ortho);
      const pixelsB = (await renderer.readRenderTargetPixelsAsync(rtB, 0, 0, 64, 64)) as Uint8Array;
      const centerB = sampleRgba(pixelsB, 64, 32, 32);
      expect(centerB[0]).toBeGreaterThan(200);
      expect(centerB[1]).toBeLessThan(20);
      expect(centerB[2]).toBeGreaterThan(90);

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

      // EffectComposer with RenderPass + ShaderPass
      renderer.setRenderTarget(null);
      const composer = new EffectComposer(renderer);
      composer.addPass(new RenderPass(sceneA, camA));
      const tintPass = new ShaderPass({
        uniforms: {
          tDiffuse: { value: null },
          uTint: { value: new Vector3(1, 1, 1) },
        },
        vertexShader: `
          varying vec2 vUv;
          void main() {
            vUv = uv;
            gl_Position = vec4(position.xy, 0.0, 1.0);
          }
        `,
        fragmentShader: `
          uniform sampler2D tDiffuse;
          uniform vec3 uTint;
          varying vec2 vUv;
          void main() {
            vec4 c = texture2D(tDiffuse, vUv);
            gl_FragColor = vec4(c.rgb * uTint, 1.0);
          }
        `,
      });
      composer.addPass(tintPass);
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

  it('Tier 1.4: supports MRT RenderTarget (2 attachments), RenderTarget.depthTexture sampling, and partial clears', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();

      // 1. MRT RenderTarget with 2 color attachments written by a single GLSL3 ShaderMaterial
      const mrt = new RenderTarget(64, 64, { count: 2 });
      const mrtScene = new Scene();
      const ortho = new OrthographicCamera(-1, 1, 1, -1, 0, 10);
      ortho.position.z = 1;
      const mrtMat = new ShaderMaterial({
        glslVersion: GLSL3,
        vertexShader: `
          void main() {
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          layout(location = 0) out vec4 outAlbedo;
          layout(location = 1) out vec4 outExtra;
          void main() {
            outAlbedo = vec4(1.0, 0.0, 0.0, 1.0);
            outExtra = vec4(0.0, 1.0, 0.0, 1.0);
          }
        `,
      });
      mrtScene.add(new Mesh(new PlaneGeometry(2, 2), mrtMat));

      renderer.setRenderTarget(mrt);
      await renderer.renderAsync(mrtScene, ortho);
      const att0 = (await renderer.readRenderTargetPixelsAsync(mrt, 0, 0, 64, 64, 0)) as Uint8Array;
      const att1 = (await renderer.readRenderTargetPixelsAsync(mrt, 0, 0, 64, 64, 1)) as Uint8Array;
      const px0 = sampleRgba(att0, 64, 32, 32);
      const px1 = sampleRgba(att1, 64, 32, 32);
      expect(px0[0]).toBeGreaterThan(220);
      expect(px0[1]).toBeLessThan(20);
      expect(px1[1]).toBeGreaterThan(220);
      expect(px1[0]).toBeLessThan(20);

      // 2. RenderTarget.depthTexture sampling in a subsequent ShaderMaterial pass
      const depthRt = new RenderTarget(64, 64);
      depthRt.depthTexture = new DepthTexture(64, 64);
      const depthScene = new Scene();
      const persp = new PerspectiveCamera(50, 1, 0.5, 10);
      persp.position.set(0, 0, 3);
      persp.lookAt(0, 0, 0);
      depthScene.add(
        new Mesh(new BoxGeometry(1.5, 1.5, 1.5), new MeshBasicMaterial({ color: 0xffffff })),
      );

      renderer.setRenderTarget(depthRt);
      await renderer.renderAsync(depthScene, persp);

      const readDepthRt = new RenderTarget(64, 64);
      const readDepthScene = new Scene();
      readDepthScene.add(
        new Mesh(
          new PlaneGeometry(2, 2),
          new ShaderMaterial({
            uniforms: { tDepth: { value: depthRt.depthTexture } },
            vertexShader: `
              varying vec2 vUv;
              void main() {
                vUv = uv;
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
              }
            `,
            fragmentShader: `
              uniform sampler2D tDepth;
              varying vec2 vUv;
              void main() {
                float d = texture2D(tDepth, vUv).r;
                gl_FragColor = vec4(d, d, d, 1.0);
              }
            `,
          }),
        ),
      );
      renderer.setRenderTarget(readDepthRt);
      await renderer.renderAsync(readDepthScene, ortho);
      const depthVis = (await renderer.readRenderTargetPixelsAsync(
        readDepthRt,
        0,
        0,
        64,
        64,
      )) as Uint8Array;
      const depthCenter = sampleRgba(depthVis, 64, 32, 32);
      const depthCorner = sampleRgba(depthVis, 64, 2, 2);
      // Standard WebGL/WebGPU [0, 1] depth: box at center is closer (smaller) than far-plane corner (255).
      expect(depthCorner[0]).toBeGreaterThan(240);
      expect(depthCenter[0]).toBeLessThan(depthCorner[0] - 15);
      expect(depthCenter[0]).toBeGreaterThan(100);

      // 3. Partial clear (autoClear = false) preserves previous pass color on the same RenderTarget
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
      supportsScene4Bgl: false,
      cull: (params) => realKernel.cull(params),
      beginFrame: (id, w, h) => realKernel.beginFrame(id, w, h),
      submitFrame: (rec) => realKernel.submitFrame(rec),
      readbackTicket: (ticketId) => realKernel.readbackTicket(ticketId),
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

  it('Tier 1.9: supports CustomBlending/MultiplyBlending, hooked PBR lighting, overrideMaterial on hooked meshes, and batched FullScreenQuad z=0 projection', {
    timeout: 60000,
  }, async () => {
    const renderer = createDirectRenderer(64);
    try {
      await renderer.init();

      // 1. Batched FullScreenQuad passes with Three.js OrthographicCamera(-1, 1, 1, -1, 0, 1)
      // (z=0 maps to gl_Position.z=-1 in WebGL; must remap to WebGPU z=0 without near-plane clipping)
      // + CustomBlending (DstColorFactor / ZeroFactor / AddEquation, matching GTAOPass.blendMaterial)
      const rt = new RenderTarget(64, 64);
      const fsCam = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
      const fsGeo = new PlaneGeometry(2, 2);

      const baseQuad = new Mesh(
        fsGeo,
        new ShaderMaterial({
          depthTest: false,
          depthWrite: false,
          vertexShader: `
            void main() {
              gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
          `,
          fragmentShader: `
            void main() {
              gl_FragColor = vec4(0.8, 0.4, 0.2, 1.0);
            }
          `,
        }),
      );
      const customBlendQuad = new Mesh(
        fsGeo,
        new ShaderMaterial({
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
          vertexShader: `
            void main() {
              gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
          `,
          fragmentShader: `
            void main() {
              gl_FragColor = vec4(0.5, 0.5, 1.0, 1.0);
            }
          `,
        }),
      );
      const mulBlendQuad = new Mesh(
        fsGeo,
        new ShaderMaterial({
          transparent: true,
          depthTest: false,
          depthWrite: false,
          blending: MultiplyBlending,
          vertexShader: `
            void main() {
              gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
          `,
          fragmentShader: `
            void main() {
              gl_FragColor = vec4(0.5, 1.0, 0.5, 1.0);
            }
          `,
        }),
      );

      // Prime async GLSL compilation once, then execute all 3 passes in one deferred batch
      renderer.setRenderTarget(rt);
      renderer.autoClear = true;
      await renderer.renderAsync(baseQuad, fsCam);
      renderer.autoClear = false;
      await renderer.renderAsync(customBlendQuad, fsCam);
      await renderer.renderAsync(mulBlendQuad, fsCam);

      renderer.autoClear = true;
      renderer.render(baseQuad, fsCam);
      renderer.autoClear = false;
      renderer.render(customBlendQuad, fsCam);
      renderer.render(mulBlendQuad, fsCam);

      // Expected RGB: (0.8 * 0.5 * 0.5, 0.4 * 0.5 * 1.0, 0.2 * 1.0 * 0.5) = (0.2, 0.2, 0.1) -> ~(51, 51, 26)
      const blended = (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array;
      const blendPx = sampleRgba(blended, 64, 32, 32);
      expect(blendPx[0]).toBeGreaterThan(38);
      expect(blendPx[0]).toBeLessThan(64);
      expect(blendPx[1]).toBeGreaterThan(38);
      expect(blendPx[1]).toBeLessThan(64);
      expect(blendPx[2]).toBeGreaterThan(15);
      expect(blendPx[2]).toBeLessThan(38);

      // 2. onBeforeCompile hooked MeshStandardMaterial receives PBR scene lighting (non-black)
      // AND respects scene.overrideMaterial = MeshNormalMaterial
      renderer.autoClear = true;
      const litScene = new Scene();
      litScene.background = new Color(0x000000);
      const sun = new DirectionalLight(0xffffff, 3.0);
      sun.position.set(0, 0, 5);
      litScene.add(sun);
      const hookedMat = new MeshStandardMaterial({
        color: 0xe0b040,
        roughness: 0.6,
        metalness: 0.0,
      });
      hookedMat.onBeforeCompile = (shader) => {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <map_fragment>',
          '#include <map_fragment>\ndiffuseColor.rgb *= vec3(1.0, 0.95, 0.85);',
        );
      };
      litScene.add(new Mesh(new BoxGeometry(2, 2, 2), hookedMat));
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

      // 3. Textured onBeforeCompile material honors stockDefines (USE_MAP / USE_ROUGHNESSMAP /
      // USE_METALNESSMAP) AND receives decay=0 SpotLight shadow from the shared shadow atlas.
      renderer.shadowMap.enabled = true;
      const shScene = new Scene();
      shScene.background = new Color(0x000000);
      const blueTex = new DataTexture(new Uint8Array([30, 80, 230, 255]), 1, 1, RGBAFormat);
      blueTex.needsUpdate = true;
      // ORM: R=255 (ao), G=210 (rough), B=0 (non-metal) — must zero out metalness: 1.0 via USE_METALNESSMAP
      const ormTex = new DataTexture(new Uint8Array([255, 210, 0, 255]), 1, 1, RGBAFormat);
      ormTex.needsUpdate = true;
      const texHookMat = new MeshStandardMaterial({
        map: blueTex,
        roughnessMap: ormTex,
        metalnessMap: ormTex,
        roughness: 1.0,
        metalness: 1.0,
      });
      texHookMat.onBeforeCompile = (shader) => {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <map_fragment>',
          '#include <map_fragment>\ndiffuseColor.rgb *= 1.0;',
        );
      };
      const recvPlane = new Mesh(new PlaneGeometry(8, 8), texHookMat);
      recvPlane.rotation.x = -Math.PI / 2;
      recvPlane.receiveShadow = true;
      shScene.add(recvPlane);

      const blocker = new Mesh(
        new BoxGeometry(3.0, 0.2, 6.0),
        new MeshStandardMaterial({ color: 0xffffff }),
      );
      blocker.position.set(-1.5, 2.0, 0);
      blocker.castShadow = true;
      shScene.add(blocker);

      const spot = new SpotLight(0xffffff, 5.0, 0, Math.PI / 4, 0.1, 0);
      spot.position.set(0, 8, 0);
      spot.target.position.set(0, 0, 0);
      spot.castShadow = true;
      spot.shadow.camera.near = 2;
      spot.shadow.camera.far = 12;
      shScene.add(spot, spot.target);

      const topCam = new PerspectiveCamera(50, 1, 0.1, 30);
      topCam.position.set(0, 5.5, 0.01);
      topCam.lookAt(0, 0, 0);
      renderer.setRenderTarget(rt);
      await renderer.renderAsync(shScene, topCam);
      const shPixels = (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64)) as Uint8Array;
      const shadowedPx = sampleRgba(shPixels, 64, 18, 32);
      const unshadowedPx = sampleRgba(shPixels, 64, 46, 32);
      // Blue map sampled + dielectric via metalnessMap (blue dominates red)
      expect(unshadowedPx[2]).toBeGreaterThan(100);
      expect(unshadowedPx[2]).toBeGreaterThan(unshadowedPx[0] + 50);
      // Left half occluded by blocker receives significantly less SpotLight radiance
      expect(unshadowedPx[2]).toBeGreaterThan(shadowedPx[2] + 50);
    } finally {
      await renderer.dispose();
    }
  });
});
