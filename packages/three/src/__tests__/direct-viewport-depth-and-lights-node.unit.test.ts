import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import {
  AdditiveBlending,
  Color,
  DataTexture,
  DirectionalLight,
  FogExp2,
  FramebufferTexture,
  HemisphereLight,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NoToneMapping,
  PerspectiveCamera,
  PlaneGeometry,
  PointLight,
  RGBAFormat,
  Scene,
  SphereGeometry,
  SpotLight,
  SRGBColorSpace,
} from 'three/src/Three.Core.js';
import {
  cameraFar,
  cameraNear,
  diffuseColor,
  exp,
  float,
  lights,
  max,
  mix,
  oneMinus,
  perspectiveDepthToViewZ,
  positionView,
  positionWorld,
  projectionDepth,
  saturate,
  screenUV,
  smoothstep,
  vec2,
  vec3,
  viewportDepthTexture,
  viewportSharedTexture,
} from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { MeshStandardNodeMaterial, ThreeCompatibilityError, WebGPURenderer } from '../index';

function sampleRgb(
  pixels: Uint8Array,
  width: number,
  height: number,
  u: number,
  v: number,
): readonly [number, number, number] {
  const x = Math.min(width - 1, Math.max(0, Math.floor(width * u)));
  const y = Math.min(height - 1, Math.max(0, Math.floor(height * v)));
  const idx = (y * width + x) * 4;
  return [pixels[idx] as number, pixels[idx + 1] as number, pixels[idx + 2] as number];
}

describe('Direct-kernel viewportDepthTexture & NodeMaterial.lightsNode parity', () => {
  it('snapshots opaque depth for transparent viewportDepthTexture(screenUV) materials with zero compat issues and clean trim recovery', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 160;
    const height = 120;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
      antialias: false,
    });
    await renderer.init();
    renderer.setSize(width, height, false);
    renderer.toneMapping = NoToneMapping;

    const scene = new Scene();
    scene.background = new Color(0x204060);
    const camera = new PerspectiveCamera(42, width / height, 0.25, 100);
    camera.position.set(0, 4.5, 8.0);
    camera.lookAt(0, 0.0, 0.0);

    scene.add(new HemisphereLight(0xffffff, 0x808080, 0.6));
    const sun = new DirectionalLight(0xffffff, 2.0);
    sun.position.set(4, 10, 6);
    scene.add(sun);

    // Sloped opaque seabed: shallow near top of screen (z = -2, y ~ 0.0), deep near bottom (z = +4, y ~ -2.4).
    const bedGeo = new PlaneGeometry(16, 14, 16, 16);
    bedGeo.rotateX(-Math.PI / 2);
    const bPos = bedGeo.attributes.position;
    for (let i = 0; i < bPos.count; i++) {
      const z = bPos.getZ(i);
      bPos.setY(i, (-1.0 - z) * 0.42);
    }
    bedGeo.computeVertexNormals();
    const bed = new Mesh(bedGeo, new MeshStandardMaterial({ color: 0x8a795d, roughness: 0.9 }));
    scene.add(bed);

    // Transparent water surface at y = 0 sampling viewportDepthTexture(screenUV).
    const waterGeo = new PlaneGeometry(16, 14, 8, 8);
    waterGeo.rotateX(-Math.PI / 2);
    const waterMat = new MeshStandardNodeMaterial({
      transparent: true,
      depthWrite: false,
      roughness: 0.2,
      metalness: 0.0,
    });
    const depthSample = viewportDepthTexture(screenUV);
    const sceneZ = perspectiveDepthToViewZ(
      projectionDepth(depthSample.r, cameraNear, cameraFar),
      cameraNear,
      cameraFar,
    ).negate();
    const surfZ = positionView.z.negate();
    const opticalDepth = max(sceneZ.sub(surfZ), float(0.0));
    const absorb = float(1.0).sub(exp(opticalDepth.mul(-1.4)));
    const foam = oneMinus(smoothstep(0.02, 0.35, opticalDepth));
    const waterCol = mix(vec3(0.08, 0.55, 0.68), vec3(0.02, 0.08, 0.25), absorb);
    waterMat.colorNode = mix(waterCol, vec3(0.98, 0.98, 1.0), foam);
    waterMat.opacityNode = saturate(smoothstep(0.0, 0.1, opticalDepth).mul(0.8).add(0.2).add(foam));
    scene.add(new Mesh(waterGeo, waterMat));

    try {
      const rb1 = await renderer.renderAndReadbackDirect(scene, camera);
      const report = renderer.inspectDirectKernel().compatibility;
      expect(report.droppedBuckets).toBe(0);
      expect(report.degradedBuckets).toBe(0);
      expect(report.approximatedBuckets).toBe(0);

      const graphInfo = renderer.getKernelSceneRenderer()?.inspectGraph();
      expect(graphInfo?.passes.some((p) => p.name === 'standard-opaque-depth-snapshot')).toBe(true);

      // Dry beach above water (v = 0.30) must stay sandy (R > B).
      const [sandR, , sandB] = sampleRgb(rb1.pixels, width, height, 0.5, 0.3);
      // Shoreline foam collar (v = 0.46, where water y=0 intersects seabed) must show bright white/foam lift.
      const [shoreR, shoreG, shoreB] = sampleRgb(rb1.pixels, width, height, 0.5, 0.46);
      // Deep foreground water (v = 0.88, seabed ~2m below water) must show dark deep-blue absorption.
      const [deepR, deepG, deepB] = sampleRgb(rb1.pixels, width, height, 0.5, 0.88);
      expect(sandR).toBeGreaterThan(sandB + 20);
      expect(shoreR).toBeGreaterThan(135);
      expect(shoreG).toBeGreaterThan(165);
      expect(shoreB).toBeGreaterThan(175);
      expect(deepR).toBeLessThan(65);
      expect(deepB).toBeGreaterThan(deepR + 50);
      expect(shoreR - deepR).toBeGreaterThan(90);
      expect(shoreG - deepG).toBeGreaterThan(80);

      // Trim transient pool textures and verify clean re-allocation on the very next frame.
      renderer.getKernelSceneRenderer()?.trimPoolTextures();
      const rb2 = await renderer.renderAndReadbackDirect(scene, camera);
      const [shoreR2, shoreG2] = sampleRgb(rb2.pixels, width, height, 0.5, 0.46);
      const [deepR2, deepG2] = sampleRgb(rb2.pixels, width, height, 0.5, 0.88);
      expect(shoreR2 - deepR2).toBeGreaterThan(90);
      expect(shoreG2 - deepG2).toBeGreaterThan(80);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('enforces per-material NodeMaterial.lightsNode light subsets and seeds DiffuseColor for emissiveNode with zero compat issues', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 180;
    const height = 100;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
      antialias: false,
    });
    await renderer.init();
    renderer.setSize(width, height, false);
    renderer.toneMapping = NoToneMapping;

    const scene = new Scene();
    scene.background = new Color(0x050508);
    const camera = new PerspectiveCamera(35, width / height, 0.1, 60);
    camera.position.set(0, 0.0, 7.2);
    camera.lookAt(0, 0.0, 0.0);

    // Excluded scene lights: bright blue HemisphereLight, intense red DirectionalLight, cyan SpotLight.
    const hemi = new HemisphereLight(0x2244ff, 0x112288, 1.2);
    scene.add(hemi);

    const redDir = new DirectionalLight(0xff1810, 4.5);
    redDir.position.set(0, 2.0, 6.0);
    scene.add(redDir);

    const greenPoint = new PointLight(0x00ff22, 22.0, 25, 2);
    greenPoint.position.set(0.0, 0.6, 3.2);
    scene.add(greenPoint);

    const cyanSpot = new SpotLight(0x10e8ff, 30.0, 25, Math.PI / 3, 0.2, 2);
    cyanSpot.position.set(2.5, 1.5, 4.0);
    cyanSpot.target.position.set(0, 0, 0);
    scene.add(cyanSpot, cyanSpot.target);

    // Solid warm-red albedo texture to verify diffuseColor.rgb seeding in emissiveNode.
    const redTexData = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < redTexData.length; i += 4) {
      redTexData[i] = 230;
      redTexData[i + 1] = 180;
      redTexData[i + 2] = 160;
      redTexData[i + 3] = 255;
    }
    const clothTex = new DataTexture(redTexData, 4, 4, RGBAFormat);
    clothTex.colorSpace = SRGBColorSpace;
    clothTex.needsUpdate = true;

    const sphereGeo = new SphereGeometry(0.72, 24, 18);

    // Left: default scene lighting (receives redDir + greenPoint + cyanSpot + blue hemi).
    const leftMat = new MeshStandardNodeMaterial({
      color: 0xffffff,
      roughness: 0.75,
      metalness: 0.0,
    });
    const leftSphere = new Mesh(sphereGeo, leftMat);
    leftSphere.position.set(-1.95, 0, 0);
    scene.add(leftSphere);

    // Center: lightsNode = lights([greenPoint]) ONLY (must exclude redDir, cyanSpot, and blue hemi!).
    const subsetLights = lights([greenPoint]);
    const centerMat = new MeshStandardNodeMaterial({
      color: 0xffffff,
      roughness: 0.75,
      metalness: 0.0,
    });
    centerMat.lightsNode = subsetLights;
    const centerSphere = new Mesh(sphereGeo, centerMat);
    centerSphere.position.set(0.0, 0, 0);
    scene.add(centerSphere);

    // Right: lightsNode = lights([greenPoint]) + emissiveNode reading diffuseColor.rgb + aoNode.
    const rightMat = new MeshStandardNodeMaterial({
      map: clothTex,
      roughness: 0.75,
      metalness: 0.0,
    });
    rightMat.lightsNode = subsetLights;
    rightMat.emissiveNode = diffuseColor.rgb.mul(vec3(1.1, 0.0, 0.0));
    rightMat.aoNode = mix(float(0.4), float(1.0), smoothstep(-0.7, 0.7, positionWorld.y));
    const rightSphere = new Mesh(sphereGeo, rightMat);
    rightSphere.position.set(1.95, 0, 0);
    scene.add(rightSphere);

    try {
      const rb = await renderer.renderAndReadbackDirect(scene, camera);
      const report = renderer.inspectDirectKernel().compatibility;
      expect(report.droppedBuckets).toBe(0);
      expect(report.degradedBuckets).toBe(0);
      expect(report.approximatedBuckets).toBe(0);

      // Left sphere: receives strong redDir -> red channel is high.
      const [lR, lG] = sampleRgb(rb.pixels, width, height, 0.25, 0.5);
      expect(lR).toBeGreaterThan(150);
      expect(lG).toBeGreaterThan(100);

      // Center sphere: ONLY greenPoint illuminates it (redDir, cyanSpot & blue hemi excluded!).
      const [cR, cG, cB] = sampleRgb(rb.pixels, width, height, 0.5, 0.5);
      expect(cG).toBeGreaterThan(100);
      expect(cR).toBeLessThan(20);
      expect(cB).toBeLessThan(60);
      expect(cG).toBeGreaterThan(cR * 4);

      // Right sphere: diffuseColor.rgb seeded from clothTex produces strong red emissive despite redDir being excluded.
      const [rR, rG] = sampleRgb(rb.pixels, width, height, 0.75, 0.5);
      expect(rR).toBeGreaterThan(150);
      expect(rG).toBeGreaterThan(45);
    } finally {
      clothTex.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('snapshots opaque scene color for viewportSharedTexture(uv) + viewportDepthTexture(uv) refraction while still rejecting unbound FramebufferTexture', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 160;
    const height = 120;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
      antialias: false,
    });
    await renderer.init();
    renderer.setSize(width, height, false);
    renderer.toneMapping = NoToneMapping;

    const scene = new Scene();
    scene.background = new Color(0x080c14);
    const camera = new PerspectiveCamera(42, width / height, 0.25, 100);
    camera.position.set(0, 0, 7.5);
    camera.lookAt(0, 0, 0);

    scene.add(new HemisphereLight(0xffffff, 0x808080, 1.0));
    const sun = new DirectionalLight(0xffffff, 1.8);
    sun.position.set(2, 4, 6);
    scene.add(sun);

    // Split opaque background behind water: bright red on left half, bright green on right half.
    const leftPanel = new Mesh(
      new PlaneGeometry(4.5, 6),
      new MeshStandardMaterial({ color: 0xee2211, roughness: 0.8 }),
    );
    leftPanel.position.set(-2.25, 0, -2.0);
    scene.add(leftPanel);
    const rightPanel = new Mesh(
      new PlaneGeometry(4.5, 6),
      new MeshStandardMaterial({ color: 0x11ee22, roughness: 0.8 }),
    );
    rightPanel.position.set(2.25, 0, -2.0);
    scene.add(rightPanel);

    // Transparent refracting surface combining viewportSharedTexture(refractedUV) + viewportDepthTexture(screenUV).
    const glassMat = new MeshStandardNodeMaterial({
      transparent: true,
      depthWrite: false,
      roughness: 0.15,
      metalness: 0.0,
    });
    const refractedUv = screenUV.add(vec2(0.28, 0.0)).clamp(vec2(0.02, 0.02), vec2(0.98, 0.98));
    const refractedCol = viewportSharedTexture(refractedUv).rgb;
    const depthSample = viewportDepthTexture(screenUV);
    const sceneZ = perspectiveDepthToViewZ(
      projectionDepth(depthSample.r, cameraNear, cameraFar),
      cameraNear,
      cameraFar,
    ).negate();
    const surfZ = positionView.z.negate();
    const thickness = saturate(max(sceneZ.sub(surfZ), float(0.0)).mul(0.5));
    glassMat.colorNode = mix(vec3(0.05, 0.1, 0.2), refractedCol, thickness);
    glassMat.opacityNode = float(1.0);
    const glass = new Mesh(new PlaneGeometry(8, 6), glassMat);
    glass.position.set(0, 0, 0.5);
    scene.add(glass);

    try {
      const rb1 = await renderer.renderAndReadbackDirect(scene, camera);
      const report = renderer.inspectDirectKernel().compatibility;
      expect(report.droppedBuckets).toBe(0);
      expect(report.degradedBuckets).toBe(0);
      expect(report.approximatedBuckets).toBe(0);

      const graphInfo = renderer.getKernelSceneRenderer()?.inspectGraph();
      expect(graphInfo?.passes.some((p) => p.name === 'standard-opaque-color-snapshot')).toBe(true);
      expect(graphInfo?.passes.some((p) => p.name === 'standard-opaque-depth-snapshot')).toBe(true);

      // Center-left (u = 0.36) shifts +0.28 right -> samples green panel (u = 0.64) instead of red!
      const [refrR, refrG] = sampleRgb(rb1.pixels, width, height, 0.36, 0.5);
      expect(refrG).toBeGreaterThan(100);
      expect(refrG).toBeGreaterThan(refrR + 50);

      // Far-left (u = 0.10) shifts +0.28 -> u = 0.38, still on red panel.
      const [farR, farG] = sampleRgb(rb1.pixels, width, height, 0.1, 0.5);
      expect(farR).toBeGreaterThan(100);
      expect(farR).toBeGreaterThan(farG + 50);

      // Trim transient pool textures and verify clean re-allocation on the next frame.
      renderer.getKernelSceneRenderer()?.trimPoolTextures();
      const rb2 = await renderer.renderAndReadbackDirect(scene, camera);
      const [refrR2, refrG2] = sampleRgb(rb2.pixels, width, height, 0.36, 0.5);
      expect(refrG2).toBeGreaterThan(100);
      expect(refrG2).toBeGreaterThan(refrR2 + 50);

      // Negative contract: directly binding an unbacked user FramebufferTexture must still throw.
      const badScene = new Scene();
      const badFbTex = new FramebufferTexture(32, 32);
      const badMesh = new Mesh(
        new PlaneGeometry(2, 2),
        new MeshStandardMaterial({ map: badFbTex }),
      );
      badScene.add(badMesh);
      expect(() => renderer.render(badScene, camera)).toThrow(ThreeCompatibilityError);
      badFbTex.dispose();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('keeps HemisphereLight without scene.environment diffuse-only (no fabricated metallic specular)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 128;
    const height = 80;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
      antialias: false,
    });
    await renderer.init();
    renderer.setSize(width, height, false);
    renderer.toneMapping = NoToneMapping;

    const scene = new Scene();
    scene.background = new Color(0x000000);
    scene.environment = null;
    const camera = new PerspectiveCamera(35, width / height, 0.1, 50);
    camera.position.set(0, 0, 6);
    camera.lookAt(0, 0, 0);

    // Bright sky HemisphereLight ONLY (no directional lights, no environment cubemap).
    scene.add(new HemisphereLight(0xffffff, 0xcccccc, 1.4));

    const dielectricSphere = new Mesh(
      new SphereGeometry(0.9, 24, 18),
      new MeshStandardMaterial({ color: 0xffffff, metalness: 0.0, roughness: 0.35 }),
    );
    dielectricSphere.position.set(-1.3, 0, 0);
    scene.add(dielectricSphere);

    const metallicSphere = new Mesh(
      new SphereGeometry(0.9, 24, 18),
      new MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.15 }),
    );
    metallicSphere.position.set(1.3, 0, 0);
    scene.add(metallicSphere);

    try {
      const rb = await renderer.renderAndReadbackDirect(scene, camera);
      const [dR, dG, dB] = sampleRgb(rb.pixels, width, height, 0.28, 0.5);
      const [mR, mG, mB] = sampleRgb(rb.pixels, width, height, 0.72, 0.5);
      // Dielectric receives bright HemisphereLight diffuse irradiance.
      expect(dR).toBeGreaterThan(150);
      expect(dG).toBeGreaterThan(150);
      expect(dB).toBeGreaterThan(150);
      // Pure metal with scene.environment === null has zero diffuse and zero IBL specular.
      expect(mR).toBeLessThan(8);
      expect(mG).toBeLessThan(8);
      expect(mB).toBeLessThan(8);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('recovers rough-metal direct-light multi-scattering energy while preserving dielectric & smooth energy conservation', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 160;
    const height = 80;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
      antialias: false,
    });
    await renderer.init();
    renderer.setSize(width, height, false);
    renderer.toneMapping = NoToneMapping;

    const scene = new Scene();
    scene.background = new Color(0x000000);
    scene.environment = null;
    const camera = new PerspectiveCamera(35, width / height, 0.1, 50);
    camera.position.set(0, 0, 7.2);
    camera.lookAt(0, 0, 0);

    // Head-on directional light (N = V = L = +Z at sphere center) so analytic BRDF is exact:
    // Single-scattering rough metal (r=0.9, F0=1): D*V = 1/(4*pi*a^2) with a=0.81 -> ~0.121*pi = 0.380 linear -> ~166 sRGB.
    // With Turquin multi-scattering (Ess ~ 0.62 -> ms_comp ~ 1.61): ~0.612 linear -> ~206 sRGB (+40 sRGB!).
    const sun = new DirectionalLight(0xffffff, Math.PI);
    sun.position.set(0, 0, 10);
    scene.add(sun);

    const roughMetal = new Mesh(
      new SphereGeometry(0.85, 24, 18),
      new MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.9 }),
    );
    roughMetal.position.set(-1.6, 0, 0);
    scene.add(roughMetal);

    const roughDielectric = new Mesh(
      new SphereGeometry(0.85, 24, 18),
      new MeshStandardMaterial({ color: 0x808080, metalness: 0.0, roughness: 0.9 }),
    );
    roughDielectric.position.set(1.6, 0, 0);
    scene.add(roughDielectric);

    try {
      const rb = await renderer.renderAndReadbackDirect(scene, camera);
      const [mR, mG, mB] = sampleRgb(rb.pixels, width, height, 0.25, 0.5);
      const [dR, dG, dB] = sampleRgb(rb.pixels, width, height, 0.75, 0.5);
      // Rough metal recovers multi-scattering energy (> 190 sRGB vs ~166 without compensation) without clipping.
      expect(mR).toBeGreaterThan(190);
      expect(mR).toBeLessThan(245);
      expect(Math.abs(mR - mG)).toBeLessThanOrEqual(2);
      expect(Math.abs(mR - mB)).toBeLessThanOrEqual(2);
      // Matte dielectric (albedo ~0.216 linear, F0=0.04, off-axis N.L ~0.94) stays well-conserved around 110..140 sRGB.
      expect(dR).toBeGreaterThan(110);
      expect(dR).toBeLessThan(140);
      expect(Math.abs(dR - dG)).toBeLessThanOrEqual(2);
      expect(Math.abs(dR - dB)).toBeLessThanOrEqual(2);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('fades AdditiveBlending materials toward black in bright daytime fog without whitening, while normal materials fog toward fogColor', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 160;
    const height = 80;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
      antialias: false,
    });
    await renderer.init();
    renderer.setSize(width, height, false);
    renderer.toneMapping = NoToneMapping;

    const scene = new Scene();
    scene.background = new Color(0x000000);
    // Strong bright daytime white fog (at dist = 10: fog_f = 1 - exp(-(10*0.16)^2) = 0.923).
    scene.fog = new FogExp2(0xffffff, 0.16);
    const camera = new PerspectiveCamera(35, width / height, 0.1, 80);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);

    // Left (x = -2.2): black AdditiveBlending card in dense white fog -> must contribute 0 (never add white fog_hdr!).
    const addBlack = new Mesh(
      new PlaneGeometry(1.6, 2.4),
      new MeshBasicMaterial({
        color: 0x000000,
        transparent: true,
        opacity: 1.0,
        depthWrite: false,
        blending: AdditiveBlending,
      }),
    );
    addBlack.position.set(-2.2, 0, 0);
    scene.add(addBlack);

    // Center (x = 0): pure-red AdditiveBlending card in dense white fog -> fades toward black (R attenuated, G/B stay 0!).
    const addRed = new Mesh(
      new PlaneGeometry(1.6, 2.4),
      new MeshBasicMaterial({
        color: 0xff0000,
        transparent: true,
        opacity: 1.0,
        depthWrite: false,
        blending: AdditiveBlending,
      }),
    );
    addRed.position.set(0, 0, 0);
    scene.add(addRed);

    // Right (x = +2.2): black NormalBlending transparent card in dense white fog -> MUST fog toward white (> 200 sRGB)!
    const normalBlack = new Mesh(
      new PlaneGeometry(1.6, 2.4),
      new MeshBasicMaterial({
        color: 0x000000,
        transparent: true,
        opacity: 1.0,
        depthWrite: false,
      }),
    );
    normalBlack.position.set(2.2, 0, 0);
    scene.add(normalBlack);

    try {
      const rb = await renderer.renderAndReadbackDirect(scene, camera);
      // Camera at z=10, fov=35, aspect=2 -> halfW=6.31; x=-2.2/0/+2.2 project to u=0.326/0.5/0.674.
      const [lbR, lbG, lbB] = sampleRgb(rb.pixels, width, height, 0.33, 0.5);
      const [arR, arG, arB] = sampleRgb(rb.pixels, width, height, 0.5, 0.5);
      const [nbR, nbG, nbB] = sampleRgb(rb.pixels, width, height, 0.67, 0.5);

      // Additive black card adds ZERO white fog (stays black <= 2).
      expect(lbR).toBeLessThanOrEqual(2);
      expect(lbG).toBeLessThanOrEqual(2);
      expect(lbB).toBeLessThanOrEqual(2);

      // Additive red card fades toward black (~0.077 linear -> ~79 sRGB red) with ZERO white fog added to G/B.
      expect(arR).toBeGreaterThan(40);
      expect(arR).toBeLessThan(130);
      expect(arG).toBeLessThanOrEqual(2);
      expect(arB).toBeLessThanOrEqual(2);

      // Normal transparent card STILL blends toward bright white fog_hdr (> 200 sRGB).
      expect(nbR).toBeGreaterThan(200);
      expect(nbG).toBeGreaterThan(200);
      expect(nbB).toBeGreaterThan(200);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });
});
