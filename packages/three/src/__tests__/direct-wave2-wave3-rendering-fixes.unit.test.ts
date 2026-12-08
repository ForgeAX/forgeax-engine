import { buildKernel4BglCustomSurfaceWgsl } from '@forgeax/engine-render-kernel';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { bloom } from 'three/examples/jsm/tsl/display/BloomNode.js';
import {
  MeshLambertNodeMaterial,
  MeshStandardNodeMaterial,
} from 'three/src/materials/nodes/NodeMaterials.js';
import {
  ACESFilmicToneMapping,
  AddEquation,
  BoxGeometry,
  BufferAttribute,
  Color,
  CustomBlending,
  DataTexture,
  DirectionalLight,
  DoubleSide,
  EquirectangularReflectionMapping,
  FloatType,
  HemisphereLight,
  InstancedMesh,
  LinearSRGBColorSpace,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  NoToneMapping,
  OneMinusSrcAlphaFactor,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
  PointLight,
  RenderTarget,
  RGBAFormat,
  Scene,
  SphereGeometry,
  SRGBColorSpace,
  SrcAlphaFactor,
  UnsignedByteType,
  Vector2,
  ZeroFactor,
} from 'three/src/Three.Core.js';
import {
  abs,
  cameraViewMatrix,
  clamp,
  dot,
  float,
  max,
  mix,
  normalize,
  normalLocal,
  normalView,
  pass,
  positionLocal,
  positionViewDirection,
  positionWorld,
  pow,
  sin,
  smoothstep,
  texture,
  uv,
  vec3,
  vec4,
} from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { prepareDirectNodeSurface } from '../direct/direct-node-surface';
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

async function renderPipelinePixels(
  renderer: WebGPURenderer,
  pipe: RenderPipeline,
  scene: Scene,
  cam: PerspectiveCamera | OrthographicCamera,
  w: number,
  h: number,
): Promise<Uint8Array> {
  await pipe.renderAsync();
  const plan = (pipe as unknown as { cachedTslPlan?: unknown }).cachedTslPlan;
  expect(plan).toBeDefined();
  const r = renderer as unknown as {
    readyDirect(): {
      renderAndReadback(
        s: Scene,
        c: PerspectiveCamera | OrthographicCamera,
        opts: unknown,
      ): Promise<{ readonly pixels: Uint8Array }>;
    };
    buildDirectRenderOptions(
      h: unknown,
      s: Scene,
      c: PerspectiveCamera | OrthographicCamera,
      post: unknown,
    ): unknown;
  };
  const host = r.readyDirect();
  const opts = r.buildDirectRenderOptions(host, scene, cam, { tslPostGraph: plan });
  const rb = await host.renderAndReadback(scene, cam, opts);
  expect(rb.pixels.byteLength).toBe(w * h * 4);
  return rb.pixels;
}

describe('Wave 2 & Wave 3 rendering parity fixes (UE 5.8.1 aligned)', () => {
  it('compiles and renders BloomNode via 5-mip separable HDR pyramid in TSL post DAG (#15)', async () => {
    const scene = new Scene();
    scene.background = new Color(0x000000);
    const cam = new PerspectiveCamera(35, 1, 0.1, 40);
    cam.position.set(0, 0, 8);
    cam.lookAt(0, 0, 0);

    const emissiveMat = new MeshStandardMaterial({
      color: 0x000000,
      emissive: new Color(8.0, 5.0, 1.5),
      emissiveIntensity: 1.0,
      roughness: 0.9,
    });
    scene.add(new Mesh(new SphereGeometry(0.9, 24, 16), emissiveMat));

    const scenePass = pass(scene, cam);
    const sceneColor = scenePass.getTextureNode('output');
    const bloomPass = bloom(sceneColor, 0.65, 0.5, 1.0);
    const plan = compileDirectTslPostGraph(
      sceneColor.add(bloomPass),
      true,
      undefined,
      ACESFilmicToneMapping,
    );
    expect(plan).toBeDefined();
    expect(plan?.passes.some((p) => p.kind === 'builtin-bloom')).toBe(true);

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
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.0;

      const pipe = new RenderPipeline(renderer);
      pipe.outputColorTransform = true;
      pipe.outputNode = sceneColor.add(bloomPass);
      pipe.needsUpdate = true;

      const withBloomPx = await renderPipelinePixels(renderer, pipe, scene, cam, w, h);
      // Sample an outer ring well outside the sphere silhouette (sphere radius ~23px at center 64,64)
      const haloOn = avgRegionLuma(withBloomPx, w, 18, 56, 34, 72);
      expect(haloOn).toBeGreaterThan(15);

      bloomPass.strength.value = 0.0;
      const withoutBloomPx = await renderPipelinePixels(renderer, pipe, scene, cam, w, h);
      const haloOff = avgRegionLuma(withoutBloomPx, w, 18, 56, 34, 72);
      expect(haloOff).toBeLessThan(2);
      expect(haloOn - haloOff).toBeGreaterThan(15);

      pipe.dispose();
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('computes true inverse-transpose det_sign normals on mirrored InstancedMesh and keeps single mirrored Mesh outward (#17)', async () => {
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: '',
    });
    expect(wgsl).toContain('let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);');
    expect(wgsl).toContain('tangent.w * det_sign');

    if (!isNativeRenderKernelAvailable()) return;
    const w = 96;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;
      renderer.toneMappingExposure = 1.0;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const cam = new OrthographicCamera(-3, 3, 2, -2, 0.1, 20);
      cam.position.set(0, 0, 8);
      cam.lookAt(0, 0, 0);

      // Pure upper-front directional light: outward-facing top hemisphere is lit, inward-facing is dark.
      const sun = new DirectionalLight(0xffffff, 2.5);
      sun.position.set(0, 6, 6);
      scene.add(sun);

      const mat = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.7, metalness: 0.0 });
      const geo = new SphereGeometry(0.75, 24, 16);

      // Left: normal single Mesh; Center: single mirrored Mesh (scale.x = -1, outward front face kept via mirroredFrontFace)
      const normalMesh = new Mesh(geo, mat);
      normalMesh.position.set(-2.0, 0, 0);
      scene.add(normalMesh);

      const singleMirrored = new Mesh(geo, mat);
      singleMirrored.position.set(0.0, 0, 0);
      singleMirrored.scale.set(-1, 1, 1);
      scene.add(singleMirrored);

      // Right: InstancedMesh with negative-det mirrored instance (cullMode=back shows inner CCW wall with true (M^-1)^T*n pointing down/away)
      const inst = new InstancedMesh(geo, mat, 1);
      const m4 = new Matrix4().compose(
        singleMirrored.position.clone().set(2.0, 0, 0),
        singleMirrored.quaternion,
        singleMirrored.scale,
      );
      inst.setMatrixAt(0, m4);
      inst.instanceMatrix.needsUpdate = true;
      scene.add(inst);

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      // Top-half luma of left normal mesh vs center single mirrored mesh must match closely
      const leftTop = avgRegionLuma(px, w, 10, 20, 22, 30);
      const centerTop = avgRegionLuma(px, w, 42, 20, 54, 30);
      expect(leftTop).toBeGreaterThan(150);
      expect(Math.abs(leftTop - centerTop)).toBeLessThan(8);

      // Right negative-det InstancedMesh shows the inner back hemisphere (cullMode=back).
      // True inverse-transpose normal (M^-1)^T*n = cofactor(M)*sign(det(M)) points outward:
      // at the bottom-back inner wall it points (0, -0.7, -0.7) -> dark under upper-front light (0, +6, +6),
      // whereas the buggy cofactor-only normal pointed (0, +0.7, +0.7) -> bright (>200).
      const rightTop = avgRegionLuma(px, w, 74, 20, 86, 28);
      const rightBottom = avgRegionLuma(px, w, 74, 36, 86, 44);
      expect(rightTop).toBeLessThan(leftTop - 40);
      expect(rightBottom).toBeLessThan(5);

      // Flip directional light to lower-back (0, -6, -6): now the true outward bottom-back normal catches light!
      sun.position.set(0, -6, -6);
      const pxBack = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      const rightBottomBackLit = avgRegionLuma(pxBack, w, 74, 36, 86, 44);
      expect(rightBottomBackLit).toBeGreaterThan(100);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('uses UV-derivative tangent basis and UE 5.8.1 ModifyGGXAnisotropicNormalRoughness (#18)', async () => {
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: '',
    });
    expect(wgsl).toContain('let uv_t = q1perp * duv_dx.x + q0perp * duv_dy.x;');
    expect(wgsl).toContain(
      'let aniso_keep = clamp(1.0 - anisotropy * (1.0 - roughness), 0.0, 1.0);',
    );

    if (!isNativeRenderKernelAvailable()) return;
    const w = 96;
    const h = 96;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = ACESFilmicToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      // Bright horizontal equatorial studio band in equirectangular HDR env
      const ew = 64;
      const eh = 32;
      const edata = new Float32Array(ew * eh * 4);
      for (let y = 0; y < eh; y++) {
        const theta = ((y + 0.5) / eh - 0.5) * Math.PI;
        const eqBand = Math.exp(-theta * theta * 14) * 6.0 + 0.2;
        for (let x = 0; x < ew; x++) {
          const idx = (y * ew + x) * 4;
          edata[idx] = eqBand;
          edata[idx + 1] = eqBand;
          edata[idx + 2] = eqBand;
          edata[idx + 3] = 1;
        }
      }
      const envTex = new DataTexture(edata, ew, eh, RGBAFormat, FloatType);
      envTex.mapping = EquirectangularReflectionMapping;
      envTex.colorSpace = LinearSRGBColorSpace;
      envTex.needsUpdate = true;
      scene.environment = envTex;

      const cam = new PerspectiveCamera(30, 1, 0.1, 30);
      cam.position.set(0, 0, 5.2);
      cam.lookAt(0, 0, 0);

      // SphereGeometry with NO vertex tangent attribute, vertical strand normal map + strong anisotropy
      const sphere = new Mesh(
        new SphereGeometry(1.0, 48, 32),
        new MeshPhysicalMaterial({
          color: 0x161414,
          roughness: 0.32,
          metalness: 0.0,
          anisotropy: 0.72,
          anisotropyRotation: 0.0,
        }),
      );
      scene.add(sphere);

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      const eqCenter = avgRegionLuma(px, w, 34, 42, 62, 54);
      const topPole = avgRegionLuma(px, w, 40, 22, 56, 30);
      expect(eqCenter).toBeGreaterThan(topPole + 15);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('preserves CustomBlending alpha state on TSL NodeMaterials for sceneColor.a post coupling (#22 lobby_glass_alpha)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 128;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.0;

      const scene = new Scene();
      scene.background = new Color(0x10141c);
      const cam = new OrthographicCamera(-2, 2, 1, -1, 0.1, 20);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      const paneGeo = new PlaneGeometry(1.4, 1.4);

      // Left: Architectural 1F Lobby Glass exact CustomBlending Alpha=(Zero, OneMinusSrcAlpha)
      const customBlendGlass = new MeshStandardNodeMaterial({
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
        roughness: 0.04,
        metalness: 0.0,
      });
      (customBlendGlass as unknown as { forceSinglePass: boolean }).forceSinglePass = true;
      customBlendGlass.colorNode = vec3(0.015, 0.028, 0.036);
      customBlendGlass.opacityNode = float(0.82);
      const leftPane = new Mesh(paneGeo, customBlendGlass);
      leftPane.position.set(-1.0, 0, 0);
      scene.add(leftPane);

      // Right: Standard NormalBlending control (leaves sceneColor.a = 1.0)
      const normalBlendGlass = new MeshStandardNodeMaterial({
        transparent: true,
        depthWrite: false,
        side: DoubleSide,
        roughness: 0.04,
        metalness: 0.0,
      });
      (normalBlendGlass as unknown as { forceSinglePass: boolean }).forceSinglePass = true;
      normalBlendGlass.colorNode = vec3(0.015, 0.028, 0.036);
      normalBlendGlass.opacityNode = float(0.82);
      const rightPane = new Mesh(paneGeo, normalBlendGlass);
      rightPane.position.set(1.0, 0, 0);
      scene.add(rightPane);

      const pipe = new RenderPipeline(renderer);
      pipe.outputColorTransform = true;
      const scenePass = pass(scene, cam);
      const sceneColor = scenePass.getTextureNode('output');
      const postFill = vec3(0.32, 0.38, 0.46).mul(clamp(sceneColor.a, float(0.0), float(1.0)));
      pipe.outputNode = vec4(sceneColor.rgb.add(postFill), float(1.0));
      pipe.needsUpdate = true;

      const px = await renderPipelinePixels(renderer, pipe, scene, cam, w, h);
      const customLuma = avgRegionLuma(px, w, 20, 20, 44, 44);
      const normalLuma = avgRegionLuma(px, w, 84, 20, 108, 44);
      expect(normalLuma).toBeGreaterThan(120);
      expect(customLuma).toBeLessThan(normalLuma - 45);

      pipe.dispose();
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('samples aoMap.channel=1 from uv1 attribute rather than uv0 (#30 uv_transform_multi_uv)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 64;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;
      renderer.toneMappingExposure = 1.0;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const cam = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      // Uniform ambient IBL so AO directly controls final surface luminance
      const envData = new Float32Array(16 * 8 * 4);
      for (let i = 0; i < 16 * 8; i++) {
        envData[i * 4] = 0.6;
        envData[i * 4 + 1] = 0.6;
        envData[i * 4 + 2] = 0.6;
        envData[i * 4 + 3] = 1.0;
      }
      const envTex = new DataTexture(envData, 16, 8, RGBAFormat, FloatType);
      envTex.mapping = EquirectangularReflectionMapping;
      envTex.colorSpace = LinearSRGBColorSpace;
      envTex.needsUpdate = true;
      scene.environment = envTex;

      // White albedo on uv0
      const whiteTex = new DataTexture(
        new Uint8Array([255, 255, 255, 255]),
        1,
        1,
        RGBAFormat,
        UnsignedByteType,
      );
      whiteTex.needsUpdate = true;

      // Horizontal X gradient (dark at u=0, bright at u=1) assigned to channel 1 (uv1)
      const aoData = new Uint8Array(32 * 32 * 4);
      for (let y = 0; y < 32; y++) {
        for (let x = 0; x < 32; x++) {
          const v = Math.round((0.05 + 0.95 * (x / 31)) * 255);
          const idx = (y * 32 + x) * 4;
          aoData[idx] = v;
          aoData[idx + 1] = v;
          aoData[idx + 2] = v;
          aoData[idx + 3] = 255;
        }
      }
      const aoTex = new DataTexture(aoData, 32, 32, RGBAFormat, UnsignedByteType);
      aoTex.colorSpace = NoColorSpace;
      aoTex.channel = 1;
      aoTex.needsUpdate = true;

      // Rotate uv1 by 90 deg relative to uv0: uv1.x = uv0.y -> horizontal texture gradient becomes VERTICAL!
      const geo = new PlaneGeometry(1.8, 1.8);
      const uv0 = geo.attributes.uv as BufferAttribute;
      const uv1Arr = new Float32Array(uv0.count * 2);
      for (let i = 0; i < uv0.count; i++) {
        uv1Arr[i * 2] = uv0.getY(i);
        uv1Arr[i * 2 + 1] = 1.0 - uv0.getX(i);
      }
      geo.setAttribute('uv1', new BufferAttribute(uv1Arr, 2));

      const mat = new MeshStandardMaterial({
        map: whiteTex,
        aoMap: aoTex,
        aoMapIntensity: 1.0,
        roughness: 1.0,
        metalness: 0.0,
      });
      scene.add(new Mesh(geo, mat));

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      const topLuma = avgRegionLuma(px, w, 16, 10, 48, 22);
      const bottomLuma = avgRegionLuma(px, w, 16, 42, 48, 54);
      const leftLuma = avgRegionLuma(px, w, 10, 20, 22, 44);
      const rightLuma = avgRegionLuma(px, w, 42, 20, 54, 44);

      expect(topLuma - bottomLuma).toBeGreaterThan(55);
      expect(Math.abs(leftLuma - rightLuma)).toBeLessThan(8);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('binds per-instance world_mat in TSL positionNode reading positionWorld across main and shadow passes (#25)', async () => {
    const leafTex = new DataTexture(
      new Uint8Array([255, 255, 255, 255]),
      1,
      1,
      RGBAFormat,
      UnsignedByteType,
    );
    leafTex.needsUpdate = true;
    const windMat = new MeshStandardNodeMaterial({
      side: DoubleSide,
      alphaTest: 0.32,
      roughness: 0.8,
      metalness: 0.0,
    });
    const leafS = texture(leafTex, uv());
    windMat.colorNode = vec3(0.2, 0.9, 0.2).mul(leafS.r);
    windMat.opacityNode = leafS.a;
    // Choose phase so x=+1.2 gives sin(+1.56) ~ +1.0 (shifts +X) and x=-1.2 gives sin(-1.56) ~ -1.0 (shifts -X)
    const sway = sin(positionWorld.x.mul(1.3))
      .mul(max(positionLocal.y.add(0.5), float(0.0)))
      .mul(0.6);
    windMat.positionNode = positionLocal.add(vec3(sway, float(0.0), float(0.0)));

    const geo = new PlaneGeometry(0.4, 1.0, 2, 4);
    const plan = prepareDirectNodeSurface(windMat, false, undefined, geo);
    expect(plan).toBeDefined();
    expect(plan?.wgsl).toContain('= world_mat;');
    expect(plan?.shadowWgsl).toContain('= world_mat;');

    if (!isNativeRenderKernelAvailable()) return;
    const w = 128;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const sun = new DirectionalLight(0xffffff, 2.0);
      sun.position.set(0, 2, 5);
      scene.add(sun);

      const cam = new OrthographicCamera(-3.2, 3.2, 1.6, -1.6, 0.1, 20);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      const instL = new InstancedMesh(geo, windMat, 1);
      instL.setMatrixAt(0, new Matrix4().makeTranslation(-1.2, 0, 0)); // sin(-1.56) ~ -1 -> top bends LEFT to x ~ -1.8
      instL.instanceMatrix.needsUpdate = true;
      scene.add(instL);
      const instR = new InstancedMesh(geo, windMat, 1);
      instR.setMatrixAt(0, new Matrix4().makeTranslation(1.2, 0, 0)); // sin(+1.56) ~ +1 -> top bends RIGHT to x ~ +1.8
      instR.instanceMatrix.needsUpdate = true;
      scene.add(instR);

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      // Ensure the TSL custom shader compiled & registered cleanly (no Naga out-of-bounds u_mat.extra errors).
      const sink = (
        renderer as unknown as {
          readonly directHost?: {
            readonly sceneSink?: {
              readonly assets?: {
                readonly ledger?: { snapshot?(): { readonly dropped?: number } };
              };
            };
          };
        }
      ).directHost?.sceneSink;
      expect(sink?.assets?.ledger?.snapshot?.().dropped ?? 0).toBe(0);
      // Top row (y = 20..28): if world_mat works per-instance, left blade shifts LEFT (x~28..33) and right shifts RIGHT (x~95..100);
      // if world_mat were static identity, both would stay upright at x~40 & x~88!
      const findGreenCentroidX = (xStart: number, xEnd: number): number => {
        let sumX = 0;
        let cnt = 0;
        for (let y = 20; y < 28; y++) {
          for (let x = xStart; x < xEnd; x++) {
            const g = px[(y * w + x) * 4 + 1] ?? 0;
            if (g > 40) {
              sumX += x;
              cnt += 1;
            }
          }
        }
        return cnt > 0 ? sumX / cnt : -1;
      };
      const leftTopX = findGreenCentroidX(0, 64);
      const rightTopX = findGreenCentroidX(64, 128);
      // Unbent centers would be at x = (-1.2 + 3.2)/6.4 * 128 = 40 and x = (1.2 + 3.2)/6.4 * 128 = 88.
      // With sway = +/-0.6 at y=+0.5, top bends out to x ~ 28..33 and x ~ 95..100!
      expect(leftTopX).toBeGreaterThan(0);
      expect(leftTopX).toBeLessThan(36);
      expect(rightTopX).toBeGreaterThan(92);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('casts 6-face cube shadows from multiple PointLights so exterior 2nd PointLight cannot leak through walls (#39)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 96;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.shadowMap.enabled = true;
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const cam = new PerspectiveCamera(45, w / h, 0.1, 40);
      cam.position.set(0, 1.8, 6.5);
      cam.lookAt(0, 1.5, -2.0);

      const wallMat = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0.0 });
      const addWall = (bw: number, bh: number, bd: number, x: number, y: number, z: number) => {
        const m = new Mesh(new BoxGeometry(bw, bh, bd), wallMat);
        m.position.set(x, y, z);
        m.castShadow = true;
        m.receiveShadow = true;
        scene.add(m);
      };
      // Enclosed back wall + floor + ceiling + thick right wall at x = 2.5
      addWall(6.0, 4.0, 0.3, 0, 1.8, -2.5); // Back wall
      addWall(6.0, 0.3, 6.0, 0, -0.15, 0.0); // Floor
      addWall(6.0, 0.3, 6.0, 0, 3.85, 0.0); // Ceiling
      addWall(0.4, 4.0, 6.0, 2.6, 1.8, 0.0); // Right dividing wall

      // 1st shadow-casting PointLight (dim warm, inside left)
      const light1 = new PointLight(0xffe0b0, 4.0, 10, 2);
      light1.position.set(-1.5, 2.0, -0.5);
      light1.castShadow = true;
      light1.shadow.mapSize.set(256, 256);
      light1.shadow.camera.near = 0.2;
      light1.shadow.camera.far = 10;
      scene.add(light1);

      // 2nd shadow-casting PointLight (very bright pure blue, OUTSIDE the right wall at x = 4.2!)
      const light2 = new PointLight(0x0033ff, 80.0, 12, 2);
      light2.position.set(4.2, 1.8, -1.0);
      light2.castShadow = true;
      light2.shadow.mapSize.set(256, 256);
      light2.shadow.camera.near = 0.2;
      light2.shadow.camera.far = 12;
      scene.add(light2);

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      // Sample the right half of the interior back wall (near x=1.5, well behind the right wall):
      // With 2nd cube shadow working, blue light is blocked -> R >= B (warm light only);
      // without it, blue light floods the wall -> B >> R (+150).
      let sumR = 0;
      let sumB = 0;
      let cnt = 0;
      for (let y = 20; y < 44; y++) {
        for (let x = 52; x < 68; x++) {
          const idx = (y * w + x) * 4;
          sumR += px[idx] ?? 0;
          sumB += px[idx + 2] ?? 0;
          cnt += 1;
        }
      }
      const avgR = sumR / cnt;
      const avgB = sumB / cnt;
      expect(avgR).toBeGreaterThan(20);
      expect(avgB - avgR).toBeLessThan(10);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('matches RenderTarget texture orientation across map and emissiveMap without double-flipping flipY=false targets (#32)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 128;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;

      // Offscreen scene: RED top (+Y), BLUE bottom (-Y)
      const offScene = new Scene();
      offScene.background = new Color(0x000000);
      const offCam = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      offCam.position.set(0, 0, 5);
      const topRed = new Mesh(new PlaneGeometry(2, 1), new MeshBasicMaterial({ color: 0xff0000 }));
      topRed.position.set(0, 0.5, 0);
      offScene.add(topRed);
      const botBlue = new Mesh(new PlaneGeometry(2, 1), new MeshBasicMaterial({ color: 0x0000ff }));
      botBlue.position.set(0, -0.5, 0);
      offScene.add(botBlue);

      const rt = new RenderTarget(64, 64, { colorSpace: SRGBColorSpace });
      renderer.setRenderTarget(rt);
      renderer.render(offScene, offCam);
      renderer.setRenderTarget(null);

      // Main scene: Left uses MeshBasicMaterial({ map: rt.texture }), Right uses MeshStandardMaterial({ emissiveMap: rt.texture })
      const mainScene = new Scene();
      mainScene.background = new Color(0x000000);
      const mainCam = new OrthographicCamera(-2, 2, 1, -1, 0.1, 10);
      mainCam.position.set(0, 0, 5);
      const leftQuad = new Mesh(
        new PlaneGeometry(1.6, 1.6),
        new MeshBasicMaterial({ map: rt.texture }),
      );
      leftQuad.position.set(-1.0, 0, 0);
      mainScene.add(leftQuad);

      const rightQuad = new Mesh(
        new PlaneGeometry(1.6, 1.6),
        new MeshStandardMaterial({
          color: 0x000000,
          emissive: 0xffffff,
          emissiveMap: rt.texture,
          emissiveIntensity: 1.0,
          roughness: 1.0,
        }),
      );
      rightQuad.position.set(1.0, 0, 0);
      mainScene.add(rightQuad);

      const px = (await renderer.renderAndReadbackDirect(mainScene, mainCam)).pixels;
      const sample = (x: number, y: number) => {
        const i = (y * w + x) * 4;
        return [px[i] ?? 0, px[i + 1] ?? 0, px[i + 2] ?? 0] as const;
      };
      // Both Left (map) and Right (emissiveMap) MUST have identical top/bottom orientation
      // matching Three.js r187 WebGPU/WebGL2 RenderTarget flipY=false convention (top=BLUE, bottom=RED).
      const leftTop = sample(32, 16);
      const leftBot = sample(32, 48);
      const rightTop = sample(96, 16);
      const rightBot = sample(96, 48);
      expect(leftTop[2]).toBeGreaterThan(180);
      expect(leftTop[0]).toBeLessThan(20);
      expect(rightTop[2]).toBeGreaterThan(180);
      expect(leftBot[0]).toBeGreaterThan(180);
      expect(leftBot[2]).toBeLessThan(20);
      expect(rightBot[0]).toBeGreaterThan(180);

      rt.dispose();
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('renders material.lightMap on uv1 with zero compat degraded warnings (#30 Panel 3)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 64;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const cam = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      cam.position.set(0, 0, 5);

      // Horizontal red (x=1) -> blue (x=0) lightMap bound to uv1 (rotated 90 deg -> vertical red-top / blue-bottom!)
      const lmData = new Uint8Array(32 * 32 * 4);
      for (let y = 0; y < 32; y++) {
        for (let x = 0; x < 32; x++) {
          const t = x / 31;
          const i = (y * 32 + x) * 4;
          lmData[i] = Math.round((0.1 + 0.9 * t) * 255);
          lmData[i + 1] = 20;
          lmData[i + 2] = Math.round((1.0 - 0.9 * t) * 255);
          lmData[i + 3] = 255;
        }
      }
      const lmTex = new DataTexture(lmData, 32, 32, RGBAFormat, UnsignedByteType);
      lmTex.colorSpace = SRGBColorSpace;
      lmTex.channel = 1;
      lmTex.needsUpdate = true;

      const geo = new PlaneGeometry(1.8, 1.8);
      const uv0 = geo.attributes.uv as BufferAttribute;
      const uv1Arr = new Float32Array(uv0.count * 2);
      for (let i = 0; i < uv0.count; i++) {
        uv1Arr[i * 2] = uv0.getY(i);
        uv1Arr[i * 2 + 1] = 1.0 - uv0.getX(i);
      }
      geo.setAttribute('uv1', new BufferAttribute(uv1Arr, 2));

      const mat = new MeshStandardMaterial({
        color: 0xffffff,
        lightMap: lmTex,
        lightMapIntensity: 2.0,
        roughness: 0.85,
        metalness: 0.0,
      });
      scene.add(new Mesh(geo, mat));

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      const sink = (
        renderer as unknown as {
          readonly directHost?: {
            readonly sceneSink?: {
              readonly assets?: {
                readonly ledger?: { snapshot?(): { readonly degraded?: number } };
              };
            };
          };
        }
      ).directHost?.sceneSink;
      expect(sink?.assets?.ledger?.snapshot?.().degraded ?? 0).toBe(0);

      const topI = (12 * w + 32) * 4;
      const botI = (52 * w + 32) * 4;
      expect((px[topI] ?? 0) - (px[topI + 2] ?? 0)).toBeGreaterThan(60);
      expect((px[botI + 2] ?? 0) - (px[botI] ?? 0)).toBeGreaterThan(60);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('preserves object-space normalLocal in TSL fragment shaders on rotated meshes (WAREHOUSE 02 weathering fix)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 64;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const sun = new DirectionalLight(0xffffff, 2.5);
      sun.position.set(0, 0, 5);
      scene.add(sun);
      const cam = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      cam.position.set(0, 0, 5);

      // Mirrors exchangeFinish.ts:70: select green when abs(normalLocal.x) > 0.5, red otherwise
      const mat = new MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0.0 });
      const isLocalX = smoothstep(0.45, 0.7, abs(normalLocal.x));
      mat.colorNode = mix(vec3(0.95, 0.05, 0.05), vec3(0.05, 0.95, 0.05), isLocalX);

      // Rotate Box by 90 deg around Y so its local +X face points toward +Z (camera)!
      // If normalLocal was mistakenly aliased to world-space raw_n = (0,0,1), it renders RED;
      // with true object-space normalLocal = (1,0,0), it renders GREEN!
      const box = new Mesh(new BoxGeometry(1.4, 1.4, 1.4), mat);
      box.rotation.y = Math.PI / 2;
      scene.add(box);

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      const center = (32 * w + 32) * 4;
      const r = px[center] ?? 0;
      const g = px[center + 1] ?? 0;
      expect(g).toBeGreaterThan(150);
      expect(g - r).toBeGreaterThan(100);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('does not double-count direct or hemisphere lighting on MeshLambertNodeMaterial (#22 Cell 1 / foliage grass)', async () => {
    const lambertNodeMat = new MeshLambertNodeMaterial({ color: 0x808040, side: DoubleSide });
    lambertNodeMat.normalNode = normalize(cameraViewMatrix.mul(vec4(0, 0, 1, 0)).xyz);
    const plan = prepareDirectNodeSurface(
      lambertNodeMat,
      false,
      undefined,
      new PlaneGeometry(1, 1),
    );
    expect(plan).toBeDefined();
    // Must NOT compile a redundant custom PhongLightingModel delta on top of built-in Lambert!
    expect(plan?.wgsl).not.toContain('forgeax_tsl_lm_direct');
    expect(plan?.wgsl).not.toContain('forgeax_tsl_lm_indirect');

    if (!isNativeRenderKernelAvailable()) return;
    const w = 128;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const sun = new DirectionalLight(0xfff0d4, 1.4);
      sun.position.set(0, 0, 5);
      scene.add(sun);
      scene.add(new HemisphereLight(0x88bcff, 0x7a5c3a, 0.45));

      const cam = new OrthographicCamera(-2, 2, 1, -1, 0.1, 10);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      const leftPure = new Mesh(
        new PlaneGeometry(1.5, 1.5),
        new MeshLambertMaterial({ color: 0x808040, side: DoubleSide }),
      );
      leftPure.position.set(-1.0, 0, 0);
      scene.add(leftPure);

      const rightNode = new Mesh(new PlaneGeometry(1.5, 1.5), lambertNodeMat);
      rightNode.position.set(1.0, 0, 0);
      scene.add(rightNode);

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      const leftLuma = avgRegionLuma(px, w, 20, 20, 44, 44);
      const rightLuma = avgRegionLuma(px, w, 84, 20, 108, 44);
      expect(leftLuma).toBeGreaterThan(80);
      expect(Math.abs(leftLuma - rightLuma)).toBeLessThan(4);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('uses roughness-integrated EnvBRDFApprox for clearcoat IBL to prevent grazing white rim halos (#9 clearcoat_sheen_skin)', async () => {
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: '',
    });
    expect(wgsl).toContain('let cc_dfg = env_approximate_dfg(cc_r, ndotv);');
    expect(wgsl).toContain('let f_cc_v = 0.04 * cc_dfg.x + cc_dfg.y;');

    if (!isNativeRenderKernelAvailable()) return;
    const w = 96;
    const h = 96;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const envData = new Float32Array(16 * 8 * 4);
      for (let i = 0; i < 16 * 8; i++) {
        envData[i * 4] = 1.2;
        envData[i * 4 + 1] = 1.2;
        envData[i * 4 + 2] = 1.2;
        envData[i * 4 + 3] = 1.0;
      }
      const envTex = new DataTexture(envData, 16, 8, RGBAFormat, FloatType);
      envTex.mapping = EquirectangularReflectionMapping;
      envTex.colorSpace = LinearSRGBColorSpace;
      envTex.needsUpdate = true;
      scene.environment = envTex;

      const cam = new OrthographicCamera(-1.4, 1.4, 1.4, -1.4, 0.1, 10);
      cam.position.set(0, 0, 5);
      const sphere = new Mesh(
        new SphereGeometry(1.0, 48, 32),
        new MeshPhysicalMaterial({
          color: 0x050505,
          roughness: 0.9,
          metalness: 0.0,
          clearcoat: 1.0,
          clearcoatRoughness: 0.6,
        }),
      );
      scene.add(sphere);

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      // Sample grazing silhouette edge (sphere radius ~34px around center 48,48 -> x = 16..19):
      // With EnvBRDFApprox(0.04, 0.6, NoV), grazing luma stays well-behaved (<145) instead of >215!
      const rimLuma = avgRegionLuma(px, w, 16, 44, 20, 52);
      const centerLuma = avgRegionLuma(px, w, 44, 44, 52, 52);
      expect(rimLuma).toBeGreaterThan(centerLuma + 10);
      expect(rimLuma).toBeLessThan(150);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('keeps unit bitangent and avoids cotangent fallback across mirrored UV seams with explicit tangents (#28 normal_tangent_mikkt)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 96;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const light = new DirectionalLight(0xffffff, 2.2);
      light.position.set(0, 4, 2);
      scene.add(light);
      const cam = new OrthographicCamera(-1.5, 1.5, 1.0, -1.0, 0.1, 10);
      cam.position.set(0, 0, 5);

      // Constant tangent-space normal tilted +Y (0, +0.7, +0.714 -> RGB 128, 217, 219)
      const nData = new Uint8Array(4 * 4 * 4);
      for (let i = 0; i < 16; i++) {
        nData[i * 4] = 128;
        nData[i * 4 + 1] = 217;
        nData[i * 4 + 2] = 219;
        nData[i * 4 + 3] = 255;
      }
      const nTex = new DataTexture(nData, 4, 4, RGBAFormat, UnsignedByteType);
      nTex.colorSpace = NoColorSpace;
      nTex.needsUpdate = true;

      // Exact mirrored-U seam geometry from syntheticSuite.ts:4461-4472 with explicit computeTangents()
      const geo = new PlaneGeometry(2.6, 1.8, 2, 1);
      const uvAttr = geo.attributes.uv as BufferAttribute;
      const posAttr = geo.attributes.position as BufferAttribute;
      for (let i = 0; i < uvAttr.count; i++) {
        const x = posAttr.getX(i);
        uvAttr.setX(i, x < 0 ? 0.0 : x > 0 ? 0.0 : 1.0);
      }
      uvAttr.needsUpdate = true;
      geo.computeTangents();

      const mat = new MeshStandardMaterial({
        color: 0xc0c0c0,
        normalMap: nTex,
        roughness: 0.7,
        metalness: 0.0,
      });
      scene.add(new Mesh(geo, mat));

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      // Compare outer left region vs mid-diagonal region where interpolated tangent.w crosses between +1 and -1:
      // With unit b_sign and |world_t.w| > 1e-4, bitangent stays uniform (0,+1,0) across the seam!
      const outerLuma = avgRegionLuma(px, w, 16, 20, 28, 44);
      const seamBandLuma = avgRegionLuma(px, w, 40, 24, 56, 40);
      expect(outerLuma).toBeGreaterThan(150);
      expect(Math.abs(outerLuma - seamBandLuma)).toBeLessThan(8);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('derives GeometricSpecularAA from geom_n only so high-frequency normal maps preserve specular roughness (#18)', async () => {
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: '',
    });
    expect(wgsl).toContain('dpdx(geom_n)');
    expect(wgsl).not.toContain('dpdx(n)');
    expect(wgsl).not.toContain('dpdy(n)');

    if (!isNativeRenderKernelAvailable()) return;
    const w = 96;
    const h = 96;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.0;

      // High-frequency horizontal strand normal map (12 cycles across U, matching #18)
      const sz = 128;
      const nData = new Uint8Array(sz * sz * 4);
      for (let y = 0; y < sz; y++) {
        for (let x = 0; x < sz; x++) {
          const u = x / sz;
          const nx = Math.cos(u * Math.PI * 24) * 0.55;
          const nz = Math.sqrt(Math.max(0.04, 1 - nx * nx));
          const i = (y * sz + x) * 4;
          nData[i] = Math.round((nx * 0.5 + 0.5) * 255);
          nData[i + 1] = 128;
          nData[i + 2] = Math.round((nz * 0.5 + 0.5) * 255);
          nData[i + 3] = 255;
        }
      }
      const nTex = new DataTexture(nData, sz, sz, RGBAFormat, UnsignedByteType);
      nTex.colorSpace = NoColorSpace;
      nTex.needsUpdate = true;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const light = new DirectionalLight(0xffffff, 4.0);
      light.position.set(0, 0, 5);
      scene.add(light);
      const cam = new OrthographicCamera(-1.2, 1.2, 1.2, -1.2, 0.1, 10);
      cam.position.set(0, 0, 5);

      const mat = new MeshStandardMaterial({
        color: 0x050505,
        normalMap: nTex,
        normalScale: new Vector2(1.0, 1.0),
        roughness: 0.2,
        metalness: 0.0,
      });
      scene.add(new Mesh(new PlaneGeometry(2.0, 2.0), mat));

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      // With geom_n-only specular AA, flat quad has normal_spread = 0 and retains crisp specular
      // peaks on strand crests (max pixel > 160), instead of inflating roughness to ~0.95 (max < 80).
      let maxLuma = 0;
      for (let y = 24; y < 72; y++) {
        for (let x = 24; x < 72; x++) {
          const i = (y * w + x) * 4;
          const l = 0.2126 * (px[i] ?? 0) + 0.7152 * (px[i + 1] ?? 0) + 0.0722 * (px[i + 2] ?? 0);
          if (l > maxLuma) maxLuma = l;
        }
      }
      expect(maxLuma).toBeGreaterThan(140);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('uses geometric anisotropic bitangent for IBL bent normal so normal-map ripples do not break equatorial highlights (#18)', async () => {
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: '',
    });
    expect(wgsl).toContain('let q1perp = cross(dpos_dy, geom_n) * frame_sign;');
    expect(wgsl).toContain('let aniso_tangent = cross(aniso_geom_b, v);');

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
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.0;

      // Studio environment with bright front-upper softbox (dy = +0.55)
      const ew = 64;
      const eh = 32;
      const envData = new Float32Array(ew * eh * 4);
      for (let y = 0; y < eh; y++) {
        const v = (y + 0.5) / eh;
        const phi = (1 - v) * Math.PI;
        const sp = Math.sin(phi);
        const cp = Math.cos(phi);
        for (let x = 0; x < ew; x++) {
          const u = (x + 0.5) / ew;
          const th = (u - 0.5) * Math.PI * 2;
          const dx = sp * Math.cos(th);
          const dy = cp;
          const dz = sp * Math.sin(th);
          const d = dx * 0.0 + dy * 0.55 + dz * 0.835;
          const boost = d > 0.88 ? 8.0 : 0.05;
          const idx = (y * ew + x) * 4;
          envData[idx] = boost;
          envData[idx + 1] = boost;
          envData[idx + 2] = boost;
          envData[idx + 3] = 1.0;
        }
      }
      const envTex = new DataTexture(envData, ew, eh, RGBAFormat, FloatType);
      envTex.mapping = EquirectangularReflectionMapping;
      envTex.needsUpdate = true;

      // Constant negative-Y normal map (ny = -0.35) that previously dragged perturbed aniso_b down
      const nData = new Uint8Array(4 * 4 * 4);
      for (let i = 0; i < 16; i++) {
        nData[i * 4] = 128;
        nData[i * 4 + 1] = Math.round((-0.35 * 0.5 + 0.5) * 255);
        nData[i * 4 + 2] = Math.round((Math.sqrt(1 - 0.35 * 0.35) * 0.5 + 0.5) * 255);
        nData[i * 4 + 3] = 255;
      }
      const nTex = new DataTexture(nData, 4, 4, RGBAFormat, UnsignedByteType);
      nTex.colorSpace = NoColorSpace;
      nTex.needsUpdate = true;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      scene.environment = envTex;
      const cam = new PerspectiveCamera(30, 1, 0.1, 40);
      cam.position.set(0, 0, 6);
      cam.lookAt(0, 0, 0);

      const mat = new MeshPhysicalMaterial({
        color: 0x121212,
        normalMap: nTex,
        normalScale: new Vector2(1.0, 1.0),
        roughness: 0.3,
        metalness: 0.0,
        anisotropy: 0.8,
      });
      scene.add(new Mesh(new SphereGeometry(1.0, 32, 24), mat));

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      // Upper-equator band on sphere (y=46..58, x=44..84) stays strongly lit by the softbox
      // because aniso_geom_b is not tilted downward by normalMap.y = -0.35.
      const bandLuma = avgRegionLuma(px, w, 44, 46, 84, 58);
      expect(bandLuma).toBeGreaterThan(55);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('assigns TSL normalView from material.normalNode before evaluating colorNode and opacityNode (#33 water_ocean_refraction_foam)', async () => {
    const makeMat = (withNormalNode: boolean): MeshStandardNodeMaterial => {
      const m = new MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0.0 });
      if (withNormalNode) {
        // Tilt normal nearly perpendicular to view (+X in view space) so dot(normalView, V) ~ 0
        const worldTilted = normalize(vec3(float(0.99), float(0.0), float(0.14)));
        m.normalNode = normalize(cameraViewMatrix.mul(vec4(worldTilted, 0)).xyz);
      }
      const ndotv = clamp(dot(normalView, positionViewDirection), 0.0, 1.0);
      const fresnel = pow(float(1.0).sub(ndotv), 4.0);
      m.colorNode = mix(vec3(0.04, 0.08, 0.14), vec3(0.95, 0.98, 1.0), fresnel);
      return m;
    };

    const matWithN = makeMat(true);
    const plan = prepareDirectNodeSurface(matWithN);
    expect(plan).toBeDefined();
    // normalView must be assigned from normalNode BEFORE computing dot(normalView, positionViewDirection)
    const evalIdx = plan?.wgsl.indexOf('fn forgeax_tsl_eval') ?? -1;
    const evalBody = plan?.wgsl.slice(evalIdx) ?? '';
    const assignIdx = evalBody.indexOf('normalView = ');
    const secondAssignIdx = evalBody.indexOf('normalView = ', assignIdx + 1);
    const dotIdx = evalBody.indexOf('dot( normalView, positionViewDirection )');
    expect(secondAssignIdx).toBeGreaterThan(assignIdx);
    expect(dotIdx).toBeGreaterThan(secondAssignIdx);

    if (!isNativeRenderKernelAvailable()) return;
    const w = 64;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;

      const cam = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      cam.position.set(0, 0, 5);
      const renderMat = async (m: MeshStandardNodeMaterial): Promise<number> => {
        const scene = new Scene();
        scene.background = new Color(0x000000);
        scene.add(new HemisphereLight(0xffffff, 0xffffff, 1.5));
        scene.add(new Mesh(new PlaneGeometry(2, 2), m));
        const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
        return avgRegionLuma(px, w, 16, 16, 48, 48);
      };

      const flatLuma = await renderMat(makeMat(false));
      const tiltedLuma = await renderMat(matWithN);
      // Flat quad faces camera (ndotv = 1 -> fresnel = 0 -> dark blue),
      // while normalNode-tilted quad has ndotv ~ 0.14 -> high fresnel -> bright white!
      expect(flatLuma).toBeLessThan(110);
      expect(tiltedLuma).toBeGreaterThan(flatLuma + 80);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('renders all 6 cube shadow faces of a second PointLight (slots 10..11) and honors per-point-light shadow bias (#39)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 128;
    const h = 96;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.shadowMap.enabled = true;
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const cam = new PerspectiveCamera(45, w / h, 0.1, 40);
      cam.position.set(0, 1.8, 6.0);
      cam.lookAt(0, 1.5, -2.0);

      const wallMat = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0.0 });
      // Sealed back wall facing +Z (camera) and right wall separating the exterior blue probe
      const backWall = new Mesh(new BoxGeometry(10.0, 4.5, 0.3), wallMat);
      backWall.position.set(0, 2.0, -4.0);
      backWall.castShadow = true;
      backWall.receiveShadow = true;
      scene.add(backWall);

      const rightWall = new Mesh(new BoxGeometry(0.28, 4.5, 8.0), wallMat);
      rightWall.position.set(3.0, 2.0, -0.5);
      rightWall.castShadow = true;
      rightWall.receiveShadow = true;
      scene.add(rightWall);

      // PointLight #1 occupies shadow slots 0..5 (higher score -> sorted first)
      const interiorWarm = new PointLight(0xffcc88, 30.0, 14, 2);
      interiorWarm.position.set(-0.5, 2.0, 0.0);
      interiorWarm.castShadow = true;
      interiorWarm.shadow.camera.near = 0.25;
      interiorWarm.shadow.camera.far = 14;
      interiorWarm.shadow.bias = -0.001;
      interiorWarm.shadow.normalBias = 0.02;
      scene.add(interiorWarm);

      // PointLight #2 occupies shadow slots 6..11; its -Z face (slot 11) MUST block light onto backWall!
      const exteriorBlue = new PointLight(0x0044ff, 80.0, 12, 2);
      exteriorBlue.position.set(4.2, 2.0, -1.0);
      exteriorBlue.castShadow = true;
      exteriorBlue.shadow.camera.near = 0.2;
      exteriorBlue.shadow.camera.far = 12;
      exteriorBlue.shadow.bias = -0.001;
      exteriorBlue.shadow.normalBias = 0.0;
      scene.add(exteriorBlue);

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      // Inspect interior back wall region (x=40..90, y=28..68): lit only by interiorWarm (R > B),
      // ZERO exteriorBlue bleed from slot 11 (-Z face)!
      let sumR = 0;
      let sumB = 0;
      let count = 0;
      for (let y = 28; y < 68; y++) {
        for (let x = 40; x < 90; x++) {
          const i = (y * w + x) * 4;
          sumR += px[i] ?? 0;
          sumB += px[i + 2] ?? 0;
          count += 1;
        }
      }
      const avgR = sumR / count;
      const avgB = sumB / count;
      expect(avgR).toBeGreaterThan(80);
      expect(avgR - avgB).toBeGreaterThan(25);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });

  it('casts independent shadows from both primary and secondary DirectionalLights (#10)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 128;
    const h = 96;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.shadowMap.enabled = true;
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const cam = new PerspectiveCamera(35, w / h, 0.2, 50);
      cam.position.set(0, 7.0, 10.5);
      cam.lookAt(0, 0, 0);

      const floor = new Mesh(
        new PlaneGeometry(16, 12),
        new MeshStandardMaterial({ color: 0xdddddd, roughness: 0.9, metalness: 0.0 }),
      );
      floor.rotation.x = -Math.PI / 2;
      floor.receiveShadow = true;
      scene.add(floor);

      const pillar = new Mesh(
        new BoxGeometry(1.0, 3.0, 1.0),
        new MeshStandardMaterial({ color: 0x666666, roughness: 0.7 }),
      );
      pillar.position.set(0, 1.5, 0);
      pillar.castShadow = true;
      scene.add(pillar);

      // Light 1 (from left, blue-ish): casts shadow to the RIGHT (+X) -> right shadow receives only red Light 2!
      const leftLight = new DirectionalLight(0x66aaff, 2.0);
      leftLight.position.set(-6, 7, 2);
      leftLight.castShadow = true;
      leftLight.shadow.camera.left = -8;
      leftLight.shadow.camera.right = 8;
      leftLight.shadow.camera.top = 6;
      leftLight.shadow.camera.bottom = -6;
      leftLight.shadow.camera.near = 1;
      leftLight.shadow.camera.far = 25;
      scene.add(leftLight);

      // Light 2 (from right, warm orange-red): casts shadow to the LEFT (-X) -> left shadow receives only blue Light 1!
      const rightLight = new DirectionalLight(0xffaa55, 2.0);
      rightLight.position.set(6, 7, 2);
      rightLight.castShadow = true;
      rightLight.shadow.camera.left = -8;
      rightLight.shadow.camera.right = 8;
      rightLight.shadow.camera.top = 6;
      rightLight.shadow.camera.bottom = -6;
      rightLight.shadow.camera.near = 1;
      rightLight.shadow.camera.far = 25;
      scene.add(rightLight);

      const px = (await renderer.renderAndReadbackDirect(scene, cam)).pixels;
      const sampleRgb = (x0: number, y0: number, x1: number, y1: number) => {
        let r = 0;
        let b = 0;
        let n = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const i = (y * w + x) * 4;
            r += px[i] ?? 0;
            b += px[i + 2] ?? 0;
            n += 1;
          }
        }
        return { r: r / n, b: b / n };
      };

      // Left shadow of pillar (blocked from warm rightLight -> blue-tinted: B > R)
      const leftShadow = sampleRgb(34, 42, 52, 54);
      // Right shadow of pillar (blocked from cool leftLight -> warm-tinted: R > B)
      const rightShadow = sampleRgb(76, 42, 94, 54);
      // Unshadowed foreground floor (lit by both lights -> bright)
      const litFloor = sampleRgb(56, 72, 72, 84);

      expect(leftShadow.b).toBeGreaterThan(leftShadow.r + 20);
      expect(rightShadow.r).toBeGreaterThan(rightShadow.b + 20);
      expect(litFloor.r + litFloor.b).toBeGreaterThan(leftShadow.r + leftShadow.b + 40);
      expect(litFloor.r + litFloor.b).toBeGreaterThan(rightShadow.r + rightShadow.b + 40);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });
});
