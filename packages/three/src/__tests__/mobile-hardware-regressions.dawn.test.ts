import {
  ACESFilmicToneMapping,
  AddEquation,
  AmbientLight,
  Bone,
  BoxGeometry,
  BufferGeometry,
  Color,
  CustomBlending,
  CylinderGeometry,
  DataArrayTexture,
  DataTexture,
  DirectionalLight,
  DoubleSide,
  EquirectangularReflectionMapping,
  Float32BufferAttribute,
  FloatType,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  MaterialReferenceNode,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  markStaticDirty,
  NearestFilter,
  OneMinusSrcAlphaFactor,
  PCFSoftShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  PostProcessing,
  RGBAFormat,
  Scene,
  Skeleton,
  SkinnedMesh,
  SRGBColorSpace,
  SrcAlphaFactor,
  setStatic,
  Uint16BufferAttribute,
  UnsignedByteType,
  Vector2,
  WebGPURenderer,
  ZeroFactor,
} from '@forgeax/engine/three';
import {
  attribute,
  cameraPosition,
  clamp,
  cross,
  dot,
  float,
  frameGroup,
  int,
  ivec2,
  materialColor,
  materialReference,
  materialRoughness,
  max,
  mix,
  normalize,
  normalLocal,
  normalMap,
  normalWorldGeometry,
  pass,
  positionLocal,
  positionWorld,
  reflect,
  renderOutput,
  round,
  select,
  texture,
  uniform,
  uv,
  vec3,
  vec4,
} from '@forgeax/engine/three/tsl';
import { ok } from '@forgeax/engine-types';
import {
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
} from 'three/src/materials/nodes/NodeMaterials.js';
import { describe, expect, it, vi } from 'vitest';

function samplePixel(
  pixels: Uint8Array,
  width: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const idx = (y * width + x) * 4;
  return [pixels[idx] ?? 0, pixels[idx + 1] ?? 0, pixels[idx + 2] ?? 0, pixels[idx + 3] ?? 0];
}

describe('Mobile hardware regression coverage on Dawn WebGPU 4-BGL', () => {
  it('Bug 2: renders split-stream 4-BGL SkinnedMesh (Location[4] float32x4) and custom vertex/instanced AttributeNodes with 0 warnings', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const renderer = new WebGPURenderer({
      alpha: false,
      forgeax: { mode: 'direct-kernel', headless: true, shadowMapSize: 256 },
    });
    try {
      await renderer.init();
      renderer.setSize(96, 64, false);

      const scene = new Scene();
      scene.background = new Color(0x000000);
      scene.add(new AmbientLight(0xffffff, 1.0));
      const sun = new DirectionalLight(0xffffff, 2.0);
      sun.position.set(3, 6, 5);
      scene.add(sun);

      const camera = new PerspectiveCamera(45, 96 / 64, 0.1, 50);
      camera.position.set(0, 0, 5);
      camera.lookAt(0, 0, 0);

      // 1) Split-stream SkinnedMesh (uv + uv1 + skinIndex + skinWeight) with TSL NodeMaterial
      const skinGeo = new BoxGeometry(0.9, 0.9, 0.9);
      const vCount = skinGeo.getAttribute('position').count;
      skinGeo.setAttribute(
        'uv1',
        new Float32BufferAttribute(new Float32Array(vCount * 2).fill(0.5), 2),
      );
      skinGeo.setAttribute('skinIndex', new Uint16BufferAttribute(new Uint16Array(vCount * 4), 4));
      const weights = new Float32Array(vCount * 4);
      for (let i = 0; i < vCount; i++) weights[i * 4] = 1;
      skinGeo.setAttribute('skinWeight', new Float32BufferAttribute(weights, 4));

      const rootBone = new Bone();
      const childBone = new Bone();
      rootBone.add(childBone);
      const skeleton = new Skeleton([rootBone, childBone]);

      const skinNodeMat = new MeshStandardNodeMaterial();
      skinNodeMat.colorNode = vec4(0.1, 0.9, 0.2, 1.0);
      const skinnedMesh = new SkinnedMesh(skinGeo, skinNodeMat);
      skinnedMesh.add(rootBone);
      skinnedMesh.bind(skeleton);
      skinnedMesh.position.set(-1.4, 0, 0);
      scene.add(skinnedMesh);

      // 2) Custom per-vertex AttributeNode on regular Mesh
      const quadGeo = new PlaneGeometry(1.1, 1.1);
      const qCount = quadGeo.getAttribute('position').count;
      const customVertCols = new Float32Array(qCount * 3);
      for (let i = 0; i < qCount; i++) {
        customVertCols[i * 3] = 0.95;
        customVertCols[i * 3 + 1] = 0.15;
        customVertCols[i * 3 + 2] = 0.1;
      }
      quadGeo.setAttribute('aCustomCol', new Float32BufferAttribute(customVertCols, 3));
      const vertAttrMat = new MeshBasicNodeMaterial();
      vertAttrMat.colorNode = vec4(attribute('aCustomCol', 'vec3'), 1.0);
      const customVertMesh = new Mesh(quadGeo, vertAttrMat);
      customVertMesh.position.set(0, 0, 0);
      scene.add(customVertMesh);

      // 3) Custom per-instance InstancedBufferAttribute on 2-instance InstancedMesh
      const instGeo = new PlaneGeometry(0.95, 0.95);
      instGeo.setAttribute(
        'aInstTint',
        new InstancedBufferAttribute(
          new Float32Array([0.1, 0.2, 0.95, 1.0, 0.95, 0.85, 0.1, 1.0]),
          4,
        ),
      );
      const instAttrMat = new MeshBasicNodeMaterial();
      instAttrMat.colorNode = attribute('aInstTint', 'vec4');
      const instMesh = new InstancedMesh(instGeo, instAttrMat, 2);
      instMesh.setMatrixAt(0, new Matrix4().makeTranslation(1.2, 0.6, 0));
      instMesh.setMatrixAt(1, new Matrix4().makeTranslation(1.2, -0.6, 0));
      instMesh.instanceMatrix.needsUpdate = true;
      scene.add(instMesh);

      const rb = await renderer.renderAndReadbackDirect(scene, camera);
      expect(warnSpy).not.toHaveBeenCalled();

      const leftGreen = samplePixel(rb.pixels, 96, 26, 32);
      const midRed = samplePixel(rb.pixels, 96, 48, 32);
      const topRightBlue = samplePixel(rb.pixels, 96, 66, 23);
      const botRightYellow = samplePixel(rb.pixels, 96, 66, 41);

      expect(leftGreen[1]).toBeGreaterThan(leftGreen[0] + 40);
      expect(midRed[0]).toBeGreaterThan(midRed[2] + 120);
      expect(topRightBlue[2]).toBeGreaterThan(topRightBlue[0] + 120);
      expect(botRightYellow[0]).toBeGreaterThan(botRightYellow[2] + 120);
      expect(botRightYellow[1]).toBeGreaterThan(botRightYellow[2] + 100);
      expect(midRed[3]).toBe(255);
    } finally {
      warnSpy.mockRestore();
      await renderer.dispose();
    }
  });

  it('Bug 3 & Bug 4: fuses bare PostProcessing with before-present UI overlay (0 surface-data prepass) and reuses static subtrees + static shadows', async () => {
    let overlayInstalled = 0;
    const uiOverlayFeature = {
      name: 'test.ui-overlay',
      stage: 'before-present' as const,
      enabled: true,
      install: () => {
        overlayInstalled += 1;
        return ok(undefined);
      },
    };

    const renderer = new WebGPURenderer({
      alpha: false,
      forgeax: {
        mode: 'direct-kernel',
        headless: true,
        shadowMapSize: 256,
        kernelFeatures: [uiOverlayFeature],
      },
    });
    try {
      await renderer.init();
      renderer.setSize(64, 64, false);
      renderer.shadowMap.enabled = true;
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.1;

      const scene = new Scene();
      scene.background = new Color(0x3a5f8a);
      scene.add(new AmbientLight(0xffffff, 0.8));
      const sun = new DirectionalLight(0xfff2dd, 2.5);
      sun.position.set(6, 12, 8);
      sun.castShadow = true;
      sun.shadow.autoUpdate = false;
      sun.shadow.needsUpdate = true;
      scene.add(sun);

      const staticCity = new Group();
      const sharedGeo = new BoxGeometry(0.8, 0.8, 0.8);
      const sharedMat = new MeshStandardMaterial({ color: 0xd8dde6, roughness: 0.5 });
      setStatic(sharedMat, true);
      for (let i = 0; i < 40; i++) {
        const m = new Mesh(sharedGeo, sharedMat);
        m.position.set(((i % 8) - 3.5) * 1.1, ((i >> 3) - 2) * 1.1, 0);
        m.castShadow = true;
        m.receiveShadow = true;
        staticCity.add(m);
      }
      scene.add(staticCity);
      scene.updateMatrixWorld(true);
      setStatic(staticCity, true);

      const camera = new PerspectiveCamera(50, 1, 0.1, 100);
      camera.position.set(0, 0, 10);
      camera.lookAt(0, 0, 0);

      const post = new PostProcessing(
        renderer,
        renderOutput(pass(scene, camera), ACESFilmicToneMapping, SRGBColorSpace),
      );
      post.outputColorTransform = false;

      // Frame 1: bakes static shadow map once, consumes sun.shadow.needsUpdate, populates sun.shadow.map
      post.render();
      await renderer.waitForGPU();
      expect(sun.shadow.needsUpdate).toBe(false);
      expect(sun.shadow.map).not.toBeNull();
      const frame1Inspect = renderer.inspectDirectKernel();
      const frame1Draws = renderer.info.render.drawCalls;
      expect(
        frame1Inspect.graph.passes.some((p) => p.name.includes('standard-scene-surface-data')),
      ).toBe(false);
      expect(frame1Inspect.graph.passes.some((p) => p.name.includes('three.tsl-post'))).toBe(false);
      expect(overlayInstalled).toBeGreaterThan(0);

      // Frame 2 (steady state): skips static subtree & skips static shadow render!
      post.render();
      await renderer.waitForGPU();
      const frame2Inspect = renderer.inspectDirectKernel();
      const frame2Draws = renderer.info.render.drawCalls;
      expect(frame2Inspect.lastSync?.skippedStaticSubtrees).toBe(1);
      expect(frame2Inspect.lastSync?.upserts).toBe(0);
      expect(frame2Draws).toBeLessThan(frame1Draws);

      // Verify exposure & opaque alpha via direct readback
      const rb = await renderer.renderAndReadbackDirect(scene, camera);
      const center = samplePixel(rb.pixels, 64, 32, 32);
      const luma = 0.2126 * center[0] + 0.7152 * center[1] + 0.0722 * center[2];
      expect(luma).toBeGreaterThan(80);
      expect(center[3]).toBe(255);
      void BufferGeometry;
    } finally {
      await renderer.dispose();
    }
  });

  it('Visual Regression A (Item 7): renders multi-material subIdx=0 TSL architectural glass with frameGroup sky uniforms, lobby transparency, and curtain-wall sky reflection', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const renderer = new WebGPURenderer({
      alpha: false,
      forgeax: { mode: 'direct-kernel', headless: true, shadowMapSize: 256 },
    });
    try {
      await renderer.init();
      renderer.setSize(96, 64, false);
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.05;

      const scene = new Scene();
      scene.background = new Color(0x05080c);
      scene.add(new AmbientLight(0xffffff, 0.7));
      const sun = new DirectionalLight(0xffffff, 2.2);
      sun.position.set(4, 8, 6);
      scene.add(sun);

      const camera = new PerspectiveCamera(45, 96 / 64, 0.1, 50);
      camera.position.set(0, 0, 5);
      camera.lookAt(0, 0, 0);

      // Warm lit lobby interior behind 1F left glass; dark unlit interior behind 2F right curtain wall
      const warmInteriorMat = new MeshStandardMaterial({
        color: 0xf08a24,
        emissive: 0xd96b12,
        emissiveIntensity: 1.1,
        roughness: 0.6,
      });
      const warmWall = new Mesh(new PlaneGeometry(1.8, 1.8), warmInteriorMat);
      warmWall.position.set(-1.15, 0, -1.2);
      scene.add(warmWall);

      const darkInteriorWall = new Mesh(
        new PlaneGeometry(1.8, 1.8),
        new MeshStandardMaterial({ color: 0x05070a, roughness: 0.9 }),
      );
      darkInteriorWall.position.set(1.15, 0, -1.2);
      scene.add(darkInteriorWall);

      // Shared frameGroup sky/sun environment uniforms for architectural glass shader
      const uZen = uniform(new Color(0.05, 0.28, 0.82)).setGroup(frameGroup);
      const uHor = uniform(new Color(0.22, 0.66, 0.95)).setGroup(frameGroup);
      const uSunK = uniform(1.0).setGroup(frameGroup);
      const uNight = uniform(0.0).setGroup(frameGroup);

      const makeGlassMaterial = (baseAlpha: number, reflWeightVal: number) => {
        const m = new MeshStandardNodeMaterial({
          transparent: true,
          depthWrite: false,
          side: DoubleSide,
          blending: CustomBlending,
          blendEquation: AddEquation,
          blendSrc: SrcAlphaFactor,
          blendDst: OneMinusSrcAlphaFactor,
          blendEquationAlpha: AddEquation,
          blendSrcAlpha: ZeroFactor,
          blendDstAlpha: OneMinusSrcAlphaFactor,
          roughness: 0.02,
          metalness: 0.001,
        });
        const alpha = float(baseAlpha);
        const skyCol = mix(uHor, uZen, float(0.58))
          .mul(mix(float(1.15), float(0.2), uNight))
          .mul(uSunK);
        m.colorNode = vec3(0.02, 0.05, 0.07);
        m.roughnessNode = float(0.02);
        m.metalnessNode = float(0.001);
        m.opacityNode = alpha;
        m.emissiveNode = skyCol.mul(float(reflWeightVal).div(max(alpha, float(0.04))));
        return m;
      };

      const mullionMat = new MeshStandardMaterial({ color: 0x22262c, roughness: 0.5 });
      const makeMultiMatPane = () => {
        // Two-group geometry where group 0 (subIdx === 0!) is the main glass pane and group 1 is a thin mullion strip
        const g = new PlaneGeometry(1.6, 1.6, 1, 2);
        g.clearGroups();
        g.addGroup(0, 6, 0); // subIdx === 0 -> glass pane (top half / center)
        g.addGroup(6, 6, 1); // subIdx === 1 -> bottom frame
        return g;
      };

      const hotelStaticGroup = new Group();
      const lobbyGlassPane = new Mesh(makeMultiMatPane(), [
        makeGlassMaterial(0.18, 0.08),
        mullionMat,
      ]);
      lobbyGlassPane.position.set(-1.15, -0.35, 0);
      hotelStaticGroup.add(lobbyGlassPane);

      const curtainGlassPane = new Mesh(makeMultiMatPane(), [
        makeGlassMaterial(0.76, 0.68),
        mullionMat,
      ]);
      curtainGlassPane.position.set(1.15, -0.35, 0);
      hotelStaticGroup.add(curtainGlassPane);

      scene.add(hotelStaticGroup);
      scene.updateMatrixWorld(true);
      setStatic(hotelStaticGroup, true);

      // Frame 1 + Frame 2 (steady static-subtree replay with frameGroup uniforms!)
      await renderer.renderAndReadbackDirect(scene, camera);
      const rb = await renderer.renderAndReadbackDirect(scene, camera);
      expect(warnSpy).not.toHaveBeenCalled();

      // Sample upper half (subIdx === 0 glass group!) of left lobby pane & right curtain wall
      const lobbyPx = samplePixel(rb.pixels, 96, 24, 28);
      const curtainPx = samplePixel(rb.pixels, 96, 72, 28);

      // 1F clear glass transmits warm orange interior (R dominates B, not opaque flat white!)
      expect(lobbyPx[0]).toBeGreaterThan(120);
      expect(lobbyPx[0]).toBeGreaterThan(lobbyPx[2] + 35);
      expect(lobbyPx[3]).toBe(255);

      // 2F curtain wall reflects cool sky blue/teal gradient (B & G dominate R, not flat white!)
      expect(curtainPx[2]).toBeGreaterThan(110);
      expect(curtainPx[2]).toBeGreaterThan(curtainPx[0] + 55);
      expect(curtainPx[1]).toBeGreaterThan(curtainPx[0] + 20);
      expect(curtainPx[3]).toBe(255);
    } finally {
      warnSpy.mockRestore();
      await renderer.dispose();
    }
  });

  it('Visual Regression B (Item 8): lights DqsStandardNodeMaterial (setupPosition + normalLocal + RGBA32F DataTexture.load) with renderGroup materialColor, dark-cloth lift, normalMap, and aoMap', async () => {
    const renderer = new WebGPURenderer({
      alpha: false,
      forgeax: { mode: 'direct-kernel', headless: true, shadowMapSize: 256 },
    });
    try {
      await renderer.init();
      renderer.setSize(96, 64, false);
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.1;

      const scene = new Scene();
      scene.background = new Color(0x080a0e);
      scene.add(new AmbientLight(0xffffff, 0.25));
      // Sun shines from +Y/+Z; geometry raw normal points -Z (away from sun!),
      // and DQS quaternion rotates normal 180 deg around Y to +Z so it is brightly lit ONLY if normalLocal deform works!
      const sun = new DirectionalLight(0xffffff, 3.2);
      sun.position.set(0, 2, 6);
      scene.add(sun);

      const camera = new PerspectiveCamera(45, 96 / 64, 0.1, 50);
      camera.position.set(0, 0, 4.5);
      camera.lookAt(0, 0, 0);

      // RGBA32F Dual-Quaternion DataTexture (2 texels: qr = (0, 1, 0, 0) [180 deg Y rot], qd = (0, 0, 0, 0))
      const dqFloats = new Float32Array([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]);
      const dqTex = new DataTexture(dqFloats, 4, 1, RGBAFormat, FloatType);
      dqTex.minFilter = NearestFilter;
      dqTex.magFilter = NearestFilter;
      dqTex.generateMipmaps = false;
      dqTex.flipY = false;
      dqTex.needsUpdate = true;

      class TestDqsCharacterMaterial extends MeshStandardNodeMaterial {
        override setupPosition(): unknown {
          const dqNode = texture(dqTex);
          const qr = dqNode.load(ivec2(int(0), int(0)));
          const rotByQ = (q: typeof qr, v: typeof positionLocal) =>
            v.add(cross(q.xyz, cross(q.xyz, v).add(v.mul(q.w))).mul(2.0));
          // Keep vertex positions in front of camera while rotating raw -Z normal to +Z via DQS quaternion!
          positionLocal.assign(positionLocal.add(vec3(0.0, 0.05, 0.0)));
          normalLocal.assign(rotByQ(qr, normalLocal));
          return positionLocal;
        }
      }

      // 2x1 sRGB albedo texture: left texel = dark cotton cloth, right texel = bright crimson-orange back print
      const albedoBytes = new Uint8Array([18, 20, 24, 255, 235, 72, 32, 255]);
      const clothMap = new DataTexture(albedoBytes, 2, 1, RGBAFormat, UnsignedByteType);
      clothMap.colorSpace = SRGBColorSpace;
      clothMap.minFilter = NearestFilter;
      clothMap.magFilter = NearestFilter;
      clothMap.needsUpdate = true;

      const flatNormalMap = new DataTexture(
        new Uint8Array([128, 128, 255, 255]),
        1,
        1,
        RGBAFormat,
        UnsignedByteType,
      );
      flatNormalMap.needsUpdate = true;

      const brightAoMap = new DataTexture(
        new Uint8Array([240, 240, 240, 255]),
        1,
        1,
        RGBAFormat,
        UnsignedByteType,
      );
      brightAoMap.needsUpdate = true;

      const dqsMat = new TestDqsCharacterMaterial({ side: DoubleSide });
      dqsMat.map = clothMap;
      dqsMat.normalMap = flatNormalMap;
      dqsMat.aoMap = brightAoMap;
      dqsMat.aoMapIntensity = 0.6;
      dqsMat.roughness = 0.72;
      dqsMat.metalness = 0.0;

      // CharacterMaterial dark-cloth monotonic albedo lift + renderGroup materialColor & materialRoughness
      const uAlbedoScale = uniform(3.4);
      const uRainWetness = uniform(0.0);
      const rawRgb = materialColor.rgb;
      const rawPeak = clamp(max(rawRgb.r, max(rawRgb.g, rawRgb.b)), float(0.0), float(1.0));
      const darkScale = float(1.0).add(
        uAlbedoScale
          .sub(1.0)
          .mul(float(1.0).sub(rawPeak))
          .div(float(1.0).add(rawPeak.div(0.05))),
      );
      const liftedRgb = rawRgb.mul(darkScale).mul(float(1.0).sub(uRainWetness.mul(0.2)));
      dqsMat.colorNode = vec4(liftedRgb, 1.0);
      dqsMat.roughnessNode = clamp(materialRoughness.mul(float(0.95)), float(0.45), float(0.95));

      const shirtGeo = new PlaneGeometry(2.4, 1.6);
      // Point raw normals in -Z (away from sun) so only DQS normalLocal rotation lights the surface!
      const nrmAttr = shirtGeo.getAttribute('normal');
      for (let i = 0; i < nrmAttr.count; i++) nrmAttr.setXYZ(i, 0, 0, -1);
      nrmAttr.needsUpdate = true;
      shirtGeo.setAttribute(
        'uv1',
        new Float32BufferAttribute(new Float32Array(shirtGeo.getAttribute('uv').array), 2),
      );

      const shirtMesh = new Mesh(shirtGeo, dqsMat);
      scene.add(shirtMesh);

      const rb = await renderer.renderAndReadbackDirect(scene, camera);
      const leftDarkCloth = samplePixel(rb.pixels, 96, 34, 32);
      const rightLogoPrint = samplePixel(rb.pixels, 96, 62, 32);

      const clothLuma =
        0.2126 * leftDarkCloth[0] + 0.7152 * leftDarkCloth[1] + 0.0722 * leftDarkCloth[2];
      // Lit grey cloth (lifted from dark cotton and lit by DQS-rotated +Z normal — not a near-black <15 silhouette!)
      expect(clothLuma).toBeGreaterThan(42);
      // Lit bright crimson-orange logo graphic on right half
      expect(rightLogoPrint[0]).toBeGreaterThan(150);
      expect(rightLogoPrint[0]).toBeGreaterThan(rightLogoPrint[2] + 85);
      expect(rightLogoPrint[3]).toBe(255);
    } finally {
      await renderer.dispose();
    }
  });

  it('Visual Regression C (Item 9): bakes one-shot static directional PCFSoftShadowMap from multi-material subIdx=0 caster on frame 1 and holds band-free shadows in 1-Pass across frames 2..10', async () => {
    const renderer = new WebGPURenderer({
      alpha: false,
      forgeax: { mode: 'direct-kernel', headless: true, shadowMapSize: 512 },
    });
    try {
      await renderer.init();
      renderer.setSize(96, 64, false);
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = PCFSoftShadowMap;
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.0;

      const scene = new Scene();
      scene.background = new Color(0x87a8d0);
      scene.add(new AmbientLight(0xffffff, 0.35));

      const sun = new DirectionalLight(0xffffff, 2.8);
      sun.position.set(0, 10, 2);
      sun.castShadow = true;
      sun.shadow.mapSize.set(512, 512);
      sun.shadow.camera.near = 1;
      sun.shadow.camera.far = 25;
      sun.shadow.camera.left = -6;
      sun.shadow.camera.right = 6;
      sun.shadow.camera.top = 6;
      sun.shadow.camera.bottom = -6;
      sun.shadow.bias = -0.0005;
      sun.shadow.autoUpdate = false;
      sun.shadow.needsUpdate = true;
      scene.add(sun);

      // Flat white hotel plaza ground receiver
      const plaza = new Mesh(
        new PlaneGeometry(12, 12),
        new MeshStandardMaterial({ color: 0xe4e8ee, roughness: 0.85, metalness: 0.0 }),
      );
      plaza.rotation.x = -Math.PI / 2;
      plaza.receiveShadow = true;
      scene.add(plaza);

      // Multi-material awning caster suspended over left half of plaza (x = -1.5, y = 2.2, z = 0)
      // BoxGeometry has 6 material groups (0..5); top/bottom are groups 2 & 3, sides include group 0!
      const casterMats = Array.from(
        { length: 6 },
        () => new MeshStandardMaterial({ color: 0x556070, roughness: 0.6 }),
      );
      const awning = new Mesh(new BoxGeometry(2.2, 0.5, 2.6), casterMats);
      awning.position.set(-1.5, 2.2, 0.2);
      awning.castShadow = true;
      awning.receiveShadow = true;

      const staticHotel = new Group();
      staticHotel.add(plaza, awning);
      scene.add(staticHotel);
      scene.updateMatrixWorld(true);
      setStatic(staticHotel, true);

      // Camera looks down at the plaza: left side (x < 0) is shadowed by awning, right side (x > 0) is open sunlit plaza
      const camera = new PerspectiveCamera(45, 96 / 64, 0.5, 40);
      camera.position.set(0, 5.2, 5.8);
      camera.lookAt(0, 0, 0);

      const post = new PostProcessing(
        renderer,
        renderOutput(pass(scene, camera), ACESFilmicToneMapping, SRGBColorSpace),
      );
      post.outputColorTransform = false;

      // Frame 1: one-shot directional shadow bake
      post.render();
      await renderer.waitForGPU();
      expect(sun.shadow.needsUpdate).toBe(false);
      expect(sun.shadow.map).not.toBeNull();
      const frame1Draws = renderer.info.render.drawCalls;

      // Steady Frames 2..10: 0 shadow re-renders, 1-Pass forward!
      for (let f = 2; f <= 10; f++) {
        post.render();
        await renderer.waitForGPU();
        const activePasses = renderer.getKernelSceneRenderer()?.getExecutedPassNames() ?? [];
        expect(activePasses.some((name) => name.includes('shadow'))).toBe(false);
        expect(activePasses.length).toBe(1);
        expect(renderer.info.render.drawCalls).toBeLessThan(frame1Draws);
      }

      // Readback steady frame 11 (still autoUpdate = false, needsUpdate = false) to verify persistent shadow & zero plaza acne bands
      const rb = await renderer.renderAndReadbackDirect(scene, camera);
      const shadowPx = samplePixel(rb.pixels, 96, 30, 38);
      const litPxA = samplePixel(rb.pixels, 96, 68, 34);
      const litPxB = samplePixel(rb.pixels, 96, 68, 38);
      const litPxC = samplePixel(rb.pixels, 96, 68, 42);

      const lumaOf = (px: [number, number, number, number]) =>
        0.2126 * px[0] + 0.7152 * px[1] + 0.0722 * px[2];
      const shadowLuma = lumaOf(shadowPx);
      const litLumas = [lumaOf(litPxA), lumaOf(litPxB), lumaOf(litPxC)];
      const minLit = Math.min(...litLumas);
      const maxLit = Math.max(...litLumas);

      expect(minLit).toBeGreaterThan(150);
      expect(minLit - shadowLuma).toBeGreaterThan(45);
      // Lit white plaza rows must not have horizontal PCFSoft shadow-acne dark bands!
      expect(maxLit - minLit).toBeLessThan(15);
    } finally {
      await renderer.dispose();
    }
  });

  it('v4 Blocker #1: 2F 2F curved DoubleSide seafoam curtain wall reflects teal upper hemisphere at camera yaw = Math.PI (180 deg) and hides CPU-released massing shell via updateMeshIndices', async () => {
    const renderer = new WebGPURenderer({
      alpha: false,
      forgeax: { mode: 'direct-kernel', headless: true, shadowMapSize: 256 },
    });
    try {
      await renderer.init();
      renderer.setSize(96, 64, false);

      const scene = new Scene();
      scene.background = new Color(0x0a1014);

      const envData = new Float32Array(32 * 16 * 4);
      for (let y = 0; y < 16; y++) {
        const isSky = y >= 8;
        for (let x = 0; x < 32; x++) {
          const o = (y * 32 + x) * 4;
          envData[o] = isSky ? 0.06 : 0.32;
          envData[o + 1] = isSky ? 0.24 : 0.31;
          envData[o + 2] = isSky ? 0.3 : 0.3;
          envData[o + 3] = 1.0;
        }
      }
      const envTex = new DataTexture(envData, 32, 16, RGBAFormat, FloatType);
      envTex.mapping = EquirectangularReflectionMapping;
      envTex.needsUpdate = true;
      scene.environment = envTex;
      scene.environmentIntensity = 0.5;

      const seafoamMat = new MeshStandardNodeMaterial({
        transparent: false,
        depthWrite: true,
        side: DoubleSide,
        roughness: 0.05,
        metalness: 0.001,
      });
      seafoamMat.envMapIntensity = 0.1;
      const pw = positionWorld;
      const viewDir = normalize(pw.sub(cameraPosition));
      const nwRaw = normalize(normalWorldGeometry);
      const faceSign = select(dot(nwRaw, viewDir).lessThan(0.0), float(1.0), float(-1.0));
      const nw = nwRaw.mul(faceSign);
      const reflDir = reflect(viewDir, nw);
      const envRefl = select(
        reflDir.y.greaterThan(0.0),
        vec3(0.035, 0.22, 0.28),
        vec3(0.45, 0.44, 0.42),
      );
      seafoamMat.colorNode = vec3(0.014, 0.042, 0.044);
      seafoamMat.roughnessNode = float(0.03);
      seafoamMat.metalnessNode = float(0.001);
      seafoamMat.emissiveNode = envRefl.mul(0.7);

      // Curved 2F-4F facade rotated in world Y so both modelNormalMatrix and v_normalWorldGeometry are exercised
      const curvedGeo = new CylinderGeometry(3.2, 3.2, 3.6, 24, 1, true, 0, Math.PI);
      const curtainWall = new Mesh(curvedGeo, seafoamMat);
      curtainWall.position.set(0, 2.8, 2.2);
      curtainWall.rotation.y = Math.PI * 0.5;
      scene.add(curtainWall);

      // Procedural grey massing shell with an ODD number of Uint16 triangles (3 triangles = 9 Uint16 indices = 18 bytes, (18 & 3) === 2!)
      const shellGeo = new BufferGeometry();
      shellGeo.setAttribute(
        'position',
        new Float32BufferAttribute(
          new Float32Array([-3.2, -2.4, 0, 3.2, -2.4, 0, 3.2, 2.4, 0, -3.2, 2.4, 0, 0.0, 2.9, 0]),
          3,
        ),
      );
      shellGeo.setAttribute(
        'normal',
        new Float32BufferAttribute(
          new Float32Array([0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1]),
          3,
        ),
      );
      const initialOddIndices = new Uint16Array([0, 2, 1, 0, 3, 2, 3, 4, 2]);
      expect(initialOddIndices.byteLength).toBe(18);
      expect(initialOddIndices.byteLength & 3).toBe(2);
      shellGeo.setIndex(new Uint16BufferAttribute(new Uint16Array(initialOddIndices), 1));
      const shellMat = new MeshStandardMaterial({
        color: 0x8e8d8a,
        roughness: 0.9,
        side: DoubleSide,
      });
      const massingShell = new Mesh(shellGeo, shellMat);
      massingShell.position.set(0, 2.6, -1.2);
      const staticCell = new Group();
      staticCell.add(massingShell);
      scene.add(staticCell);

      // South-facing camera pose: yaw = Math.PI (180 degrees looking South along +Z) towards 2F curtain wall
      const camera = new PerspectiveCamera(45, 96 / 64, 0.2, 40);
      camera.position.set(0, 1.4, -4.5);
      camera.rotation.set(0.18, Math.PI, 0, 'YXZ');
      scene.updateMatrixWorld(true);
      setStatic(staticCell, true);

      // Frame 1: odd-triangle grey procedural shell occludes 2F curtain wall
      const rb1 = await renderer.renderAndReadbackDirect(scene, camera);
      const occludedPx = samplePixel(rb1.pixels, 96, 48, 32);
      expect(Math.abs(occludedPx[0] - occludedPx[2])).toBeLessThan(12);

      // Simulate stream.js _cpuReleased = true on vertex buffer, then setObjectsHidden(["block_shell"], true) zeroing 18-byte odd-triangle index buffer via addUpdateRange
      const posAttr = shellGeo.getAttribute('position') as Float32BufferAttribute & {
        array: Float32Array;
      };
      const savedCount = posAttr.count;
      posAttr.array = new Float32Array(0);
      Object.defineProperty(posAttr, 'count', { value: savedCount, configurable: true });

      const idxAttr = shellGeo.getIndex();
      expect(idxAttr).not.toBeNull();
      if (idxAttr) {
        (idxAttr.array as Uint16Array).fill(0);
        idxAttr.addUpdateRange(0, idxAttr.count);
        idxAttr.needsUpdate = true;
      }
      markStaticDirty(staticCell);

      // Frame 2 (partial addUpdateRange on 18-byte Uint16Array): shell hidden; curved 2F 2F curtain wall reflects dark seafoam-teal!
      const rb2 = await renderer.renderAndReadbackDirect(scene, camera);
      expect(idxAttr?.updateRanges.length).toBe(0);
      for (const px of [
        samplePixel(rb2.pixels, 96, 48, 32),
        samplePixel(rb2.pixels, 96, 36, 32),
        samplePixel(rb2.pixels, 96, 60, 32),
      ]) {
        expect(px[2]).toBeGreaterThan(px[0] + 15);
        expect(px[1]).toBeGreaterThan(px[0] + 10);
        expect(px[0]).toBeLessThan(55);
      }

      // Frame 3 (A->B->A full-buffer needsUpdate without updateRanges): restore odd-triangle indices -> grey shell re-occludes
      if (idxAttr) {
        (idxAttr.array as Uint16Array).set(initialOddIndices);
        idxAttr.clearUpdateRanges();
        idxAttr.needsUpdate = true;
      }
      markStaticDirty(staticCell);
      const rb3 = await renderer.renderAndReadbackDirect(scene, camera);
      const reOccludedPx = samplePixel(rb3.pixels, 96, 48, 32);
      expect(Math.abs(reOccludedPx[0] - reOccludedPx[2])).toBeLessThan(12);

      // Frame 4 (full-buffer needsUpdate = true without addUpdateRange on 18-byte odd-triangle Uint16Array): zero indices -> shell hides again!
      if (idxAttr) {
        (idxAttr.array as Uint16Array).fill(0);
        idxAttr.clearUpdateRanges();
        idxAttr.needsUpdate = true;
      }
      markStaticDirty(staticCell);
      const rb4 = await renderer.renderAndReadbackDirect(scene, camera);
      for (const px of [
        samplePixel(rb4.pixels, 96, 48, 32),
        samplePixel(rb4.pixels, 96, 36, 32),
        samplePixel(rb4.pixels, 96, 60, 32),
      ]) {
        expect(px[2]).toBeGreaterThan(px[0] + 15);
        expect(px[1]).toBeGreaterThan(px[0] + 10);
        expect(px[0]).toBeLessThan(55);
      }
    } finally {
      await renderer.dispose();
    }
  });

  it('v6 Blocker #1: renders dotted materialRefProperty DataArrayTexture (userData._arrCol + userData._arrEmi via MatTexRefNode + aLod2) in dark seafoam-teal on cold compile, hydrated persisted template, layer needsUpdate, and pool texture swap', async () => {
    const g = globalThis as {
      __FORGEAX_TSL_TEMPLATE_STORE__?: {
        load: () => string | null;
        save: (payload: string) => void;
      };
    };
    const prevStore = g.__FORGEAX_TSL_TEMPLATE_STORE__;
    let savedTemplates: string | null = null;
    g.__FORGEAX_TSL_TEMPLATE_STORE__ = {
      load: () => savedTemplates,
      save: (payload: string) => {
        savedTemplates = payload;
      },
    };

    class MatTexRefNode extends (MaterialReferenceNode as unknown as {
      new (prop: string, inputType: string, mat?: unknown): Record<string, unknown>;
    }) {
      private readonly explicitUvNode: unknown;
      private readonly explicitDepthNode: unknown;
      constructor(prop: string, uvNode: unknown, depthNode: unknown) {
        super(prop, 'texture', null);
        this.explicitUvNode = uvNode;
        this.explicitDepthNode = depthNode;
      }
      setNodeType(uniformType: string): void {
        const proto = Object.getPrototypeOf(MatTexRefNode.prototype) as {
          setNodeType: (u: string) => void;
        };
        proto.setNodeType.call(this, uniformType);
        const inner = (this as Record<string, unknown>).node as Record<string, unknown> | null;
        if (inner) {
          inner.mergeable = false;
          inner.uvNode = this.explicitUvNode;
          (inner.setUpdateMatrix as ((v: boolean) => void) | undefined)?.(false);
          inner.depthNode = this.explicitDepthNode;
        }
      }
    }

    const createLod2ArrayTex = (layers: readonly [number, number, number, number][]) => {
      const bytes = new Uint8Array(layers.length * 4 * 4);
      for (let layer = 0; layer < layers.length; layer++) {
        const rgba = layers[layer] ?? [0, 0, 0, 255];
        for (let texel = 0; texel < 4; texel++) {
          const base = (layer * 4 + texel) * 4;
          bytes[base] = rgba[0];
          bytes[base + 1] = rgba[1];
          bytes[base + 2] = rgba[2];
          bytes[base + 3] = rgba[3];
        }
      }
      const tex = new DataArrayTexture(bytes, 2, 2, layers.length);
      tex.colorSpace = SRGBColorSpace;
      tex.minFilter = NearestFilter;
      tex.magFilter = NearestFilter;
      tex.needsUpdate = true;
      return { tex, bytes };
    };

    const buildLod2CurtainScene = () => {
      const scene = new Scene();
      const arrCol = createLod2ArrayTex([
        [210, 45, 35, 255],
        [37, 110, 122, 255], // Layer 1: dark seafoam-teal (MAT_Hotel_SuiteGlass)
      ]);
      const arrEmi = createLod2ArrayTex([
        [0, 0, 0, 255],
        [14, 52, 60, 255], // Layer 1: subtle seafoam interior glow
      ]);

      const meta = attribute('aLod2', 'vec4');
      const colSample = new MatTexRefNode('userData._arrCol', uv(), int(round(meta.x)));
      const emiSample = new MatTexRefNode('userData._arrEmi', uv(), int(round(meta.y)));
      const nightGain = materialReference('userData._nightGain', 'float');

      const mat = new MeshStandardNodeMaterial({
        roughness: 0.9,
        metalness: 0.0,
        side: DoubleSide,
      });
      mat.userData._arrCol = arrCol.tex;
      mat.userData._arrEmi = arrEmi.tex;
      mat.userData._nightGain = 1.0;
      mat.colorNode = (colSample as unknown as { rgb: unknown }).rgb as never;
      mat.emissiveNode = (
        emiSample as unknown as { rgb: { mul: (n: unknown) => unknown } }
      ).rgb.mul(nightGain) as never;

      const geo = new PlaneGeometry(4, 4);
      const vertCount = geo.getAttribute('position').count;
      const aLod2Data = new Float32Array(vertCount * 4);
      for (let i = 0; i < vertCount; i++) {
        aLod2Data[i * 4] = 1; // colLayer = 1 (seafoam-teal)
        aLod2Data[i * 4 + 1] = 1; // emiLayer = 1
      }
      geo.setAttribute('aLod2', new Float32BufferAttribute(aLod2Data, 4));
      const wall = new Mesh(geo, mat);
      const staticRoot = new Group();
      staticRoot.add(wall);
      scene.add(staticRoot);
      scene.add(new AmbientLight(0xffffff, 2.2));
      setStatic(staticRoot, true);

      const camera = new PerspectiveCamera(45, 64 / 64, 0.1, 20);
      camera.position.set(0, 0, 3.2);
      camera.lookAt(0, 0, 0);
      scene.updateMatrixWorld(true);
      return { scene, camera, mat, arrCol, arrEmi };
    };

    const renderer1 = new WebGPURenderer({
      alpha: false,
      forgeax: { mode: 'direct-kernel', headless: true, shadowMapSize: 256 },
    });
    try {
      await renderer1.init();
      renderer1.setSize(64, 64, false);
      const s1 = buildLod2CurtainScene();

      // 1. Cold compile renders dark seafoam-teal (B > G > R, NOT neutral grey 1x1 white fallback!)
      const rbCold = await renderer1.renderAndReadbackDirect(s1.scene, s1.camera);
      const coldPx = samplePixel(rbCold.pixels, 64, 32, 32);
      expect(coldPx[2]).toBeGreaterThan(coldPx[0] + 35);
      expect(coldPx[1]).toBeGreaterThan(coldPx[0] + 25);
      expect(coldPx[0]).toBeLessThan(90);

      // Flush persisted v26 compact template before spinning up Renderer #2
      await renderer1.dispose();
      expect(savedTemplates).not.toBeNull();

      // 2. Warm Renderer #2 hydrates from persisted v26 template with 0 WGSLNodeBuilder rebuilds AND renders seafoam-teal + picks up layer needsUpdate & pool swap!
      const renderer2 = new WebGPURenderer({
        alpha: false,
        forgeax: { mode: 'direct-kernel', headless: true, shadowMapSize: 256 },
      });
      try {
        await renderer2.init();
        renderer2.setSize(64, 64, false);
        const s2 = buildLod2CurtainScene();

        const rbWarm = await renderer2.renderAndReadbackDirect(s2.scene, s2.camera);
        const warmPx = samplePixel(rbWarm.pixels, 64, 32, 32);
        expect(warmPx[2]).toBeGreaterThan(warmPx[0] + 35);
        expect(warmPx[1]).toBeGreaterThan(warmPx[0] + 25);
        expect(Math.abs(warmPx[0] - coldPx[0])).toBeLessThanOrEqual(3);
        expect(Math.abs(warmPx[1] - coldPx[1])).toBeLessThanOrEqual(3);
        expect(Math.abs(warmPx[2] - coldPx[2])).toBeLessThanOrEqual(3);

        // 3. In-place layer upload (userData._arrCol.needsUpdate = true inside frozen static subtree) updates layer 1 to warm gold [220, 170, 30]
        for (let texel = 0; texel < 4; texel++) {
          const base = (1 * 4 + texel) * 4;
          s2.arrCol.bytes[base] = 220;
          s2.arrCol.bytes[base + 1] = 170;
          s2.arrCol.bytes[base + 2] = 30;
        }
        s2.arrCol.tex.needsUpdate = true;
        const rbUpdated = await renderer2.renderAndReadbackDirect(s2.scene, s2.camera);
        const updatedPx = samplePixel(rbUpdated.pixels, 64, 32, 32);
        expect(updatedPx[0]).toBeGreaterThan(updatedPx[2] + 45);

        // 4. Pool growth texture swap (s2.mat.userData._arrCol = nextTex without bumping s2.mat.version) rebinds cleanly to emerald [20, 200, 95]
        const grownPool = createLod2ArrayTex([
          [0, 0, 0, 255],
          [20, 200, 95, 255],
          [0, 0, 0, 255],
          [0, 0, 0, 255],
        ]);
        s2.arrCol.tex.dispose();
        s2.mat.userData._arrCol = grownPool.tex;
        const rbSwapped = await renderer2.renderAndReadbackDirect(s2.scene, s2.camera);
        const swappedPx = samplePixel(rbSwapped.pixels, 64, 32, 32);
        expect(swappedPx[1]).toBeGreaterThan(swappedPx[0] + 50);
        expect(swappedPx[1]).toBeGreaterThan(swappedPx[2] + 25);
      } finally {
        await renderer2.dispose();
      }
    } finally {
      if (prevStore === undefined) delete g.__FORGEAX_TSL_TEMPLATE_STORE__;
      else g.__FORGEAX_TSL_TEMPLATE_STORE__ = prevStore;
      await renderer1.dispose();
    }
  });

  it('v7 Gap #1: tangent-less & vertex-color GrassLight palm shrub with normalMap(dummyTex, vec2(0,0)) avoids Metal 0*NaN black silhouette on cold and hydrated v27 templates', async () => {
    let savedTemplates: string | null = null;
    const g = globalThis as Record<string, unknown>;
    const prevStore = g.__FORGEAX_TSL_TEMPLATE_STORE__;
    g.__FORGEAX_TSL_TEMPLATE_STORE__ = {
      load: () => savedTemplates,
      save: (payload: string) => {
        savedTemplates = payload;
      },
    };

    const buildTangentlessShrubScene = () => {
      const scene = new Scene();
      const camera = new PerspectiveCamera(45, 1, 0.1, 50);
      camera.position.set(0, 0, 3.2);
      camera.lookAt(0, 0, 0);

      const sun = new DirectionalLight(0xffffff, 3.4);
      sun.position.set(1.5, 2.5, 4.0);
      scene.add(sun);
      scene.add(new AmbientLight(0xffffff, 1.1));

      const dummyNormTex = new DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1, RGBAFormat);
      dummyNormTex.needsUpdate = true;

      const makeShrubMat = (vertexColors: boolean) => {
        const m = new MeshStandardNodeMaterial({
          roughness: 0.65,
          metalness: 0.0,
          side: DoubleSide,
          vertexColors,
        });
        m.userData._arrNs = new Vector2(0, 0);
        const scaleRef = materialReference('userData._arrNs', 'vec2');
        m.colorNode = vec3(0.35, 0.48, 0.12) as never;
        m.normalNode = normalMap(texture(dummyNormTex, uv()), scaleRef) as never;
        return m;
      };
      const matNoVCol = makeShrubMat(false);
      const matVCol = makeShrubMat(true);

      // Left half: tangent-less geometry WITHOUT vertex colors (tangent attr = vec4(0,0,0,0))
      const geoNoTan = new PlaneGeometry(1.4, 2.2);
      geoNoTan.deleteAttribute('tangent');
      const leftShrub = new Mesh(geoNoTan, matNoVCol);
      leftShrub.position.set(-0.65, 0, 0);
      scene.add(leftShrub);

      // Right half: tangent-less geometry WITH vertex colors (packed vertex stream tangent.w = 2.0, world_t = vec3(0))
      const geoVCol = new PlaneGeometry(1.4, 2.2);
      geoVCol.deleteAttribute('tangent');
      const vertCount = geoVCol.getAttribute('position').count;
      const colors = new Float32Array(vertCount * 3);
      for (let i = 0; i < vertCount; i++) {
        colors[i * 3] = 0.95;
        colors[i * 3 + 1] = 1.0;
        colors[i * 3 + 2] = 0.85;
      }
      geoVCol.setAttribute('color', new Float32BufferAttribute(colors, 3));
      const rightShrub = new Mesh(geoVCol, matVCol);
      rightShrub.position.set(0.65, 0, 0);
      scene.add(rightShrub);

      return { scene, camera };
    };

    const renderer1 = new WebGPURenderer({
      alpha: false,
      forgeax: { mode: 'direct-kernel', headless: true, shadowMapSize: 256 },
    });
    try {
      await renderer1.init();
      renderer1.setSize(64, 64, false);
      const s1 = buildTangentlessShrubScene();
      const rbCold = await renderer1.renderAndReadbackDirect(s1.scene, s1.camera);
      const leftCold = samplePixel(rbCold.pixels, 64, 18, 32);
      const rightCold = samplePixel(rbCold.pixels, 64, 46, 32);
      // Both shrubs MUST be bright sunlit green (NOT Metal 0*NaN pitch-black [0..10, 0..10, 0..10]!)
      expect(leftCold[1]).toBeGreaterThan(85);
      expect(leftCold[0]).toBeGreaterThan(60);
      expect(leftCold[1]).toBeGreaterThan(leftCold[2] + 35);
      expect(rightCold[1]).toBeGreaterThan(85);
      expect(rightCold[0]).toBeGreaterThan(60);
      expect(rightCold[1]).toBeGreaterThan(rightCold[2] + 35);

      await renderer1.dispose();
      expect(savedTemplates).not.toBeNull();
      const parsed = JSON.parse(savedTemplates ?? '{}') as {
        v: number;
        entries: Record<string, unknown>;
      };
      expect(parsed.v).toBe(28);
      expect(
        Object.keys(parsed.entries).some(
          (k) => k.startsWith('tsl-v28:') || k.startsWith('tsl-ast-v28:'),
        ),
      ).toBe(true);

      // Warm Renderer #2 hydrates persisted v27 template and renders identical sunlit green pixels on Metal!
      const renderer2 = new WebGPURenderer({
        alpha: false,
        forgeax: { mode: 'direct-kernel', headless: true, shadowMapSize: 256 },
      });
      try {
        await renderer2.init();
        renderer2.setSize(64, 64, false);
        const s2 = buildTangentlessShrubScene();
        const rbWarm = await renderer2.renderAndReadbackDirect(s2.scene, s2.camera);
        const leftWarm = samplePixel(rbWarm.pixels, 64, 18, 32);
        const rightWarm = samplePixel(rbWarm.pixels, 64, 46, 32);
        expect(leftWarm[1]).toBeGreaterThan(85);
        expect(leftWarm[0]).toBeGreaterThan(60);
        expect(rightWarm[1]).toBeGreaterThan(85);
        expect(rightWarm[0]).toBeGreaterThan(60);
        expect(Math.abs(leftWarm[1] - leftCold[1])).toBeLessThanOrEqual(3);
        expect(Math.abs(rightWarm[1] - rightCold[1])).toBeLessThanOrEqual(3);
      } finally {
        await renderer2.dispose();
      }
    } finally {
      if (prevStore === undefined) delete g.__FORGEAX_TSL_TEMPLATE_STORE__;
      else g.__FORGEAX_TSL_TEMPLATE_STORE__ = prevStore;
      await renderer1.dispose();
    }
  });

  it('v9 OPPO Gate #9 (Dawn GPU): renders moved parent above setStatic() subtree and post-order sibling Bone SkinnedMesh accurately without manual scene.updateMatrixWorld()', async () => {
    const renderer = new WebGPURenderer({
      alpha: false,
      forgeax: { mode: 'direct-kernel', headless: true, shadowMapSize: 256 },
    });
    await renderer.init();
    try {
      renderer.setSize(64, 64, false);
      const scene = new Scene();
      scene.background = new Color(0x000000);

      const camera = new PerspectiveCamera(50, 1, 0.1, 50);
      camera.position.set(0, 0, 6);
      camera.lookAt(0, 0, 0);

      scene.add(new AmbientLight(0xffffff, 0.35));
      const sun = new DirectionalLight(0xffffff, 2.5);
      sun.position.set(0, 2, 6);
      sun.target.position.set(0, 0, 0);
      scene.add(sun);

      // Left side: dynamic parent moving a setStatic() bright red mesh into (-1.5, 0, 0) on frame 2
      const dynRig = new Group();
      dynRig.position.set(-20, 0, 0); // off-screen on frame 1
      const staticCell = new Group();
      const redMesh = new Mesh(
        new BoxGeometry(1.4, 1.4, 1.4),
        new MeshStandardMaterial({ color: 0xff2222, roughness: 0.5, metalness: 0.0 }),
      );
      staticCell.add(redMesh);
      dynRig.add(staticCell);
      scene.add(dynRig);
      setStatic(staticCell);

      // Right side: SkinnedMesh added BEFORE its sibling Bone hierarchy, moved into (+1.5, 0, 0) on frame 2
      const skinGeo = new BoxGeometry(1.4, 1.4, 1.4);
      const vc = skinGeo.getAttribute('position').count;
      skinGeo.setAttribute('skinIndex', new Uint16BufferAttribute(new Uint16Array(vc * 4), 4));
      const sw = new Float32Array(vc * 4);
      for (let i = 0; i < vc; i++) sw[i * 4] = 1;
      skinGeo.setAttribute('skinWeight', new Float32BufferAttribute(sw, 4));
      const greenSkinned = new SkinnedMesh(
        skinGeo,
        new MeshStandardMaterial({ color: 0x22ff33, roughness: 0.5, metalness: 0.0 }),
      );
      scene.add(greenSkinned);

      const rootBone = new Bone();
      rootBone.position.set(0, 0, 0);
      scene.add(rootBone);
      rootBone.updateMatrixWorld(true);
      greenSkinned.updateMatrixWorld(true);
      greenSkinned.bind(new Skeleton([rootBone]));
      rootBone.position.set(20, 0, 0); // off-screen on frame 1 (no manual updateMatrixWorld!)

      // Frame 1: both objects off-screen -> left & right viewport centers are black
      const rb1 = await renderer.renderAndReadbackDirect(scene, camera);
      const left1 = samplePixel(rb1.pixels, 64, 18, 32);
      const right1 = samplePixel(rb1.pixels, 64, 46, 32);
      expect(left1[0]).toBeLessThan(10);
      expect(right1[1]).toBeLessThan(10);

      // Frame 2: move dynRig above setStatic(staticCell) to X=-1.3 and post-order rootBone to X=+1.3 WITHOUT calling scene.updateMatrixWorld()!
      dynRig.position.set(-1.3, 0, 0);
      rootBone.position.set(1.3, 0, 0);
      const rb2 = await renderer.renderAndReadbackDirect(scene, camera);
      const left2 = samplePixel(rb2.pixels, 64, 18, 32);
      const right2 = samplePixel(rb2.pixels, 64, 46, 32);
      expect(left2[0]).toBeGreaterThan(150);
      expect(left2[0]).toBeGreaterThan(left2[1] + 100);
      expect(right2[1]).toBeGreaterThan(150);
      expect(right2[1]).toBeGreaterThan(right2[0] + 100);
    } finally {
      await renderer.dispose();
    }
  });
});
