import {
  ACESFilmicToneMapping,
  AdditiveBlending,
  ArrayCamera,
  BoxGeometry,
  Color,
  CubeCamera,
  DataTexture,
  DataUtils,
  DirectionalLight,
  HalfFloatType,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MeshStandardMaterial,
  NoToneMapping,
  OrthographicCamera,
  PerspectiveCamera,
  RenderTarget,
  RGBAFormat,
  Scene,
  Texture,
  Vector2,
  Vector3,
  Vector4,
  WebGLCoordinateSystem,
  WebGPUCoordinateSystem,
} from 'three/src/Three.Core.js';
import {
  abs,
  attribute,
  Break,
  cameraFar,
  cameraNear,
  Fn,
  float,
  frontFacing,
  If,
  instanceColor,
  instanceIndex,
  int,
  Loop,
  log2,
  mat3,
  materialColor,
  mix,
  mx_noise_float,
  normalLocal,
  normalMap,
  normalWorld,
  pass,
  perspectiveDepthToViewZ,
  positionLocal,
  positionWorld,
  reference,
  reflector,
  rtt,
  screenUV,
  select,
  storage,
  texture,
  textureSize,
  transformNormal,
  uniform,
  uniformArray,
  uv,
  vec2,
  vec3,
  vec4,
  viewportUV,
} from 'three/src/Three.TSL.js';
import { describe, expect, it, vi } from 'vitest';
import {
  clearPendingShadowUpdates,
  createCollectedThreeLights,
  type DirectShadowLightLike,
  evaluateDirectShadowUpdates,
  extractDirectLighting,
} from '../direct/direct-camera-env';
import {
  auditDirectGeometryCold,
  auditDirectMaterialCold,
  DirectCompatibilityLedger,
} from '../direct/direct-compat-ledger';
import { captureDirectCubeEnvironment } from '../direct/direct-cube-capture';
import {
  packDirectNodeSurfaceExtraParams,
  prepareDirectNodeSurface,
  readDirectNodeSurfaceTextures,
} from '../direct/direct-node-surface';
import { RenderPipeline } from '../direct/direct-render-pipeline';
import { compileDirectTslPostGraph } from '../direct/direct-tsl-post-compiler';
import { packSceneDrawInstancedData } from '../direct/direct-tsl-scene-pass';
import { MeshBasicNodeMaterial, MeshStandardNodeMaterial } from '../node-materials';
import { renderThreePostProcessing, type ThreePostProcessing } from '../post-processing';
import { WebGPURenderer } from '../renderer';
import { StorageBufferAttribute } from '../storage-attributes';
import {
  captureThreeCubeCamera,
  filterThreeEnvironment,
  PMREMGenerator,
} from '../webgl-environment';

describe('RenderPipeline TSL Fn/PassTextureNode graph discovery', () => {
  it('resolves primary full-res scenePass through Fn() + rtt() + smaa() + PassTextureNode', () => {
    const mainScene = new Scene();
    const volScene = new Scene();
    const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 100);

    const scenePass = pass(mainScene, camera);
    const colorTex = scenePass.getTextureNode('output');
    const depthTex = scenePass.getTextureNode('depth');

    const volPass = pass(volScene, camera);
    volPass.setResolutionScale(0.5);
    const volTex = volPass.getTextureNode('output');

    const graded = rtt(
      Fn(() => vec4(colorTex.sample(screenUV).rgb.add(volTex.sample(screenUV).rgb), 1))(),
    );
    const smaaNode = { isSMAANode: true, textureNode: graded };
    const output = Fn(() =>
      vec4(colorTex.sample(screenUV).rgb.add(depthTex.sample(screenUV).r), 1),
    )();
    const wrapped = { node: output, inputNode: smaaNode };

    const calls: { scene: unknown; camera: unknown; post: ThreePostProcessing }[] = [];
    const fakeRenderer = {
      [renderThreePostProcessing](scene: unknown, cam: unknown, post: ThreePostProcessing) {
        calls.push({ scene, camera: cam, post });
      },
    } as unknown as WebGPURenderer;

    const pipeline = new RenderPipeline(fakeRenderer, wrapped);
    pipeline.render();
    pipeline.render();

    expect(calls).toHaveLength(2);
    expect(calls[0]?.scene).toBe(mainScene);
    expect(calls[0]?.camera).toBe(camera);
    expect(calls[0]?.post.fxaa).toBe(true);
    expect(calls[1]?.scene).toBe(mainScene);
    pipeline.dispose();
  });

  it('recompiles cached TSL post plan when renderer.toneMapping changes without toggling needsUpdate', () => {
    const mainScene = new Scene();
    const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
    const scenePass = pass(mainScene, camera);
    const colorTex = scenePass.getTextureNode('output');
    const output = Fn(() => vec4(colorTex.sample(screenUV).rgb, 1))();

    const plans: unknown[] = [];
    const fakeRenderer = {
      toneMapping: NoToneMapping,
      [renderThreePostProcessing](_scene: unknown, _cam: unknown, post: ThreePostProcessing) {
        plans.push(post.tslPostGraph);
      },
    } as unknown as WebGPURenderer & { toneMapping: number };

    const pipeline = new RenderPipeline(fakeRenderer, output);
    pipeline.outputColorTransform = true;
    pipeline.render();
    pipeline.render();
    expect(plans).toHaveLength(2);
    expect(plans[0]).toBeDefined();
    expect(plans[1]).toBe(plans[0]);

    fakeRenderer.toneMapping = ACESFilmicToneMapping;
    pipeline.render();
    expect(plans).toHaveLength(3);
    expect(plans[2]).toBeDefined();
    expect(plans[2]).not.toBe(plans[0]);
    pipeline.dispose();
  });

  it('compiles a raw passthrough TSL post graph for bare pass(scene, camera) when outputColorTransform is false', () => {
    const mainScene = new Scene();
    const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
    const scenePass = pass(mainScene, camera);

    const posts: ThreePostProcessing[] = [];
    const fakeRenderer = {
      toneMapping: ACESFilmicToneMapping,
      [renderThreePostProcessing](_scene: unknown, _cam: unknown, post: ThreePostProcessing) {
        posts.push(post);
      },
    } as unknown as WebGPURenderer;

    const pipeline = new RenderPipeline(fakeRenderer, scenePass);
    pipeline.outputColorTransform = false;
    pipeline.render();
    const planBare = posts[0]?.tslPostGraph;
    expect(planBare).toBeDefined();
    expect(planBare?.outputColorTransform).toBe(false);
    expect(planBare?.passes).toHaveLength(1);
    const pass0 = planBare?.passes[0];
    expect(pass0?.kind).toBe('wgsl-builder');
    expect(pass0?.inputs).toEqual([{ kind: 'scene-color' }]);
    if (pass0?.kind === 'wgsl-builder') {
      expect(pass0.wgsl).not.toContain('linearToSRGB');
      expect(pass0.wgsl).not.toContain('aces');
    }

    // Bare PassTextureNode('output') also preserves raw linear output when outputColorTransform=false.
    pipeline.outputNode = scenePass.getTextureNode('output');
    pipeline.render();
    expect(posts[1]?.tslPostGraph?.outputColorTransform).toBe(false);
    expect(posts[1]?.tslPostGraph?.passes).toHaveLength(1);

    // Restoring outputColorTransform=true returns to the fast native standard-tonemap path.
    pipeline.outputColorTransform = true;
    pipeline.render();
    expect(posts[2]?.tslPostGraph).toBeUndefined();
    pipeline.dispose();
  });

  it('maps WebGPUCoordinateSystem CubeCamera faces to standard WebGPU +X/-X/+Y/-Y/+Z/-Z without swapping +X and -X', async () => {
    const size = 4;
    const rt = new RenderTarget(size, size, { type: HalfFloatType });
    const cubeCam = new CubeCamera(0.1, 100, rt);
    const envScene = new Scene();

    const capturedViewDirs: Vector3[] = [];
    let lastCam: PerspectiveCamera | undefined;
    let registeredCubeBytes: Uint8Array | undefined;
    let registeredReadbackFaces: readonly Uint16Array[] | undefined;
    const invVp = new Matrix4();
    const vp = new Matrix4();
    const unprojectDir = (cam: PerspectiveCamera, ndcX: number, ndcY: number): Vector3 => {
      vp.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      invVp.copy(vp).invert();
      const p0 = new Vector4(ndcX, ndcY, 0, 1).applyMatrix4(invVp);
      const p1 = new Vector4(ndcX, ndcY, 1, 1).applyMatrix4(invVp);
      return new Vector3(
        p1.x / p1.w - p0.x / p0.w,
        p1.y / p1.w - p0.y / p0.w,
        p1.z / p1.w - p0.z / p0.w,
      ).normalize();
    };

    const fakeHost = {
      render(_scene: unknown, cam: PerspectiveCamera) {
        lastCam = cam;
        capturedViewDirs.push(unprojectDir(cam, 0, 0));
      },
      async readRenderTargetPixelsAsync() {
        const cam = lastCam as PerspectiveCamera;
        const px = new Uint16Array(size * size * 4);
        for (let y = 0; y < size; y++) {
          const ndcY = 1 - ((y + 0.5) / size) * 2;
          for (let x = 0; x < size; x++) {
            const ndcX = ((x + 0.5) / size) * 2 - 1;
            const d = unprojectDir(cam, ndcX, ndcY);
            const idx = (y * size + x) * 4;
            // Encode directional RGB in [0, 1] so every face & (u, v) axis is uniquely testable.
            px[idx] = DataUtils.toHalfFloat(d.x * 0.5 + 0.5);
            px[idx + 1] = DataUtils.toHalfFloat(d.y * 0.5 + 0.5);
            px[idx + 2] = DataUtils.toHalfFloat(d.z * 0.5 + 0.5);
            px[idx + 3] = DataUtils.toHalfFloat(1);
          }
        }
        return px;
      },
      registerCubeRenderTargetFaces(
        _target: unknown,
        _size: number,
        faces: readonly Uint16Array[],
      ) {
        registeredReadbackFaces = faces;
      },
      registerEnvironmentCubemap(_tex: unknown, _faceSize: number, bytes: Uint8Array) {
        registeredCubeBytes = new Uint8Array(bytes);
      },
    };

    await captureDirectCubeEnvironment(
      fakeHost as never,
      cubeCam,
      envScene,
      new Color(0, 0, 0),
      1,
      false,
    );

    const expectedCenters = [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [0, 0, 1],
      [0, 0, -1],
    ] as const;
    expect(capturedViewDirs).toHaveLength(6);
    for (let f = 0; f < 6; f++) {
      const got = capturedViewDirs[f] as Vector3;
      const want = expectedCenters[f] as readonly [number, number, number];
      expect(got.x).toBeCloseTo(want[0], 4);
      expect(got.y).toBeCloseTo(want[1], 4);
      expect(got.z).toBeCloseTo(want[2], 4);
    }

    expect(registeredCubeBytes).toBeDefined();
    const u16 = new Uint16Array(
      (registeredCubeBytes as Uint8Array).buffer,
      (registeredCubeBytes as Uint8Array).byteOffset,
      (registeredCubeBytes as Uint8Array).byteLength / 2,
    );
    const webgpuFaceDir = (face: number, u: number, v: number): Vector3 => {
      if (face === 0) return new Vector3(1, -v, -u).normalize();
      if (face === 1) return new Vector3(-1, -v, u).normalize();
      if (face === 2) return new Vector3(u, 1, v).normalize();
      if (face === 3) return new Vector3(u, -1, -v).normalize();
      if (face === 4) return new Vector3(u, -v, 1).normalize();
      return new Vector3(-u, -v, -1).normalize();
    };
    const faceStride = size * size * 4;
    for (let f = 0; f < 6; f++) {
      for (let y = 0; y < size; y++) {
        const v = ((y + 0.5) / size) * 2 - 1;
        for (let x = 0; x < size; x++) {
          const u = ((x + 0.5) / size) * 2 - 1;
          const want = webgpuFaceDir(f, u, v);
          const idx = f * faceStride + (y * size + x) * 4;
          const gx = DataUtils.fromHalfFloat(u16[idx] ?? 0) * 2 - 1;
          const gy = DataUtils.fromHalfFloat(u16[idx + 1] ?? 0) * 2 - 1;
          const gz = DataUtils.fromHalfFloat(u16[idx + 2] ?? 0) * 2 - 1;
          expect(gx).toBeCloseTo(want.x, 2);
          expect(gy).toBeCloseTo(want.y, 2);
          expect(gz).toBeCloseTo(want.z, 2);
        }
      }
    }
    expect(registeredReadbackFaces).toHaveLength(6);
    const readbackCenter = (faceIdx: number): [number, number, number] => {
      const f = registeredReadbackFaces?.[faceIdx] as Uint16Array;
      // Average the 4 center pixels of the 4x4 face to get the face view direction.
      const pts = [(1 * size + 1) * 4, (1 * size + 2) * 4, (2 * size + 1) * 4, (2 * size + 2) * 4];
      let x = 0;
      let y = 0;
      let z = 0;
      for (const p of pts) {
        x += DataUtils.fromHalfFloat(f[p] ?? 0) * 2 - 1;
        y += DataUtils.fromHalfFloat(f[p + 1] ?? 0) * 2 - 1;
        z += DataUtils.fromHalfFloat(f[p + 2] ?? 0) * 2 - 1;
      }
      const len = Math.hypot(x, y, z) || 1;
      return [x / len, y / len, z / len];
    };
    const expectedReadbackCenters = [
      [-1, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [0, 0, 1],
      [0, 0, -1],
    ] as const;
    for (let f = 0; f < 6; f++) {
      const got = readbackCenter(f);
      const want = expectedReadbackCenters[f] as readonly [number, number, number];
      expect(got[0]).toBeCloseTo(want[0], 2);
      expect(got[1]).toBeCloseTo(want[1], 2);
      expect(got[2]).toBeCloseTo(want[2], 2);
    }

    rt.dispose();
  });

  it('preserves varyings.positionLocal in forgeax_tsl_position when both positionNode mutates and fragment reads positionLocal', () => {
    const mat = new MeshStandardNodeMaterial();
    const uOffset = uniform(new Vector3(12, 3, -7));
    // Fragment reads positionLocal (promoting it to varyings.positionLocal), while positionNode
    // mutates positionLocal in-place (the exact pattern used by instanced car_prius x_paint).
    mat.colorNode = Fn(() => vec3(positionLocal.y.clamp(0, 1), 0.5, 0.5))();
    mat.positionNode = Fn(() => {
      positionLocal.assign(positionLocal.add(uOffset));
      return positionLocal;
    })();

    const plan = prepareDirectNodeSurface(mat, false);
    expect(plan).toBeDefined();
    const wgsl = plan?.wgsl ?? '';
    const fnStart = wgsl.indexOf('fn forgeax_tsl_position(');
    expect(fnStart).toBeGreaterThanOrEqual(0);
    const fnBody = wgsl.slice(fnStart, wgsl.indexOf('\n}', fnStart) + 2);
    expect(fnBody).toContain('varyings.positionLocal = position;');
    expect(fnBody).toContain('return ForgeaxTslVsPos(varyings.positionLocal,');
    expect(fnBody).not.toContain('return ForgeaxTslVsPos(positionLocal,');
  });
});

describe('PMREMGenerator WebGPURenderer & sigma support', () => {
  it('accepts WebGPURenderer-compatible environment symbols, non-negative sigma, and reused renderTarget', () => {
    const capture = vi.fn();
    const filter = vi.fn((texture) => texture);
    const renderer = {
      [captureThreeCubeCamera]: capture,
      [filterThreeEnvironment]: filter,
    };

    const pmrem = new PMREMGenerator(renderer);
    const probe = new Scene();

    expect(() => pmrem.fromScene(probe, -0.04)).toThrow(/sigma/);
    expect(() => pmrem.fromScene(probe, Number.NaN)).toThrow(/sigma/);

    const first = pmrem.fromScene(probe, 0.04, 0.1, 100, { size: 64 });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0]?.[2]).toBe(0.04);

    const second = pmrem.fromScene(probe, 0, 1, 1000, { renderTarget: first });
    expect(capture).toHaveBeenCalledTimes(2);
    expect(second._cubeTarget).toBe(first._cubeTarget);
    expect(capture.mock.calls[1]?.[2]).toBeUndefined();

    second.dispose();
    first.dispose();
    pmrem.dispose();
  });
});

describe('WebGPURenderer direct-kernel compatibility surface', () => {
  it('tracks MRT/renderObjectFunction and exposes compile/compute/getArrayBufferAsync directly', () => {
    const canvas = { width: 320, height: 180 } as unknown as HTMLCanvasElement;
    const direct = new WebGPURenderer({
      canvas,
      forgeax: { headless: true },
    });

    const mrtToken = { outputNodes: {} } as unknown as Parameters<WebGPURenderer['setMRT']>[0];
    const renderObjFn = vi.fn();

    expect(direct.executionMode).toBe('direct-kernel');
    expect(direct.setMRT(mrtToken)).toBe(direct);
    expect(direct.getMRT()).toBe(mrtToken);
    direct.setRenderObjectFunction(renderObjFn);
    expect(direct.getRenderObjectFunction()).toBe(renderObjFn);
    expect(() => direct.compile(new Scene(), new PerspectiveCamera())).not.toThrow();

    void direct.dispose();
  });
});

describe('Direct-kernel IBL flipY, planar ReflectorNode, and compiled TSL RenderPipeline DAG', () => {
  it('maps top rows (y >= H/2) of flipY=false DataTexture environment to skyColor and bottom rows to groundColor', () => {
    const w = 16;
    const h = 8;
    const data = new Uint16Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const isTop = y >= h / 2;
      const r = DataUtils.toHalfFloat(isTop ? 1.0 : 0.01);
      const g = DataUtils.toHalfFloat(isTop ? 0.8 : 0.01);
      const b = DataUtils.toHalfFloat(isTop ? 0.6 : 0.01);
      const a = DataUtils.toHalfFloat(1.0);
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
        data[idx + 3] = a;
      }
    }
    const env = new DataTexture(data, w, h, RGBAFormat, HalfFloatType);
    expect(env.flipY).toBe(false);

    const scene = new Scene();
    scene.environment = env;
    scene.environmentIntensity = 1.0;

    const { skylight } = extractDirectLighting(createCollectedThreeLights(), false, scene);
    expect(skylight.skyColor[0]).toBeGreaterThan(0.8);
    expect(skylight.groundColor[0]).toBeLessThan(0.05);
  });

  it('compiles planar ReflectorNode with screenUV flipX, shared texture slot, and live RT texture tracking', () => {
    const refl = reflector({ resolutionScale: 0.42, generateMipmaps: true });
    const mat = new MeshStandardNodeMaterial();
    const s0 = refl.sample(refl.uvNode).level(float(0.0)).rgb;
    const s1 = refl.sample(refl.uvNode).level(float(2.4)).rgb;
    mat.emissiveNode = s0.add(s1);

    const compiled = prepareDirectNodeSurface(mat, false);
    expect(compiled).toBeDefined();
    expect(compiled?.reflectors).toHaveLength(1);
    expect(compiled?.reflectors[0]).toBe(refl.reflector);
    expect(compiled?.textureBindings.length).toBeGreaterThanOrEqual(1);
    expect(compiled?.textureBindings.every((b) => b.slot === 0)).toBe(true);
    expect(compiled?.wgsl).toContain('forgeax_tsl_eval(');
    expect(compiled?.wgsl).toContain('textureSampleLevel( t_albedo, s_albedo,');

    const liveTex = new Texture();
    refl.reflector.textureNode.value = liveTex;
    if (compiled !== undefined && compiled.textureBindings[0] !== undefined) {
      const bound = readDirectNodeSurfaceTextures(compiled);
      expect(bound[compiled.textureBindings[0].slot]).toBe(liveTex);
    }
    refl.dispose();
  });

  it('compiles multi-pass TSL RenderPipeline DAG (rtt + depth + uniforms + noise) into RenderGraph WGSL passes', () => {
    const mainScene = new Scene();
    const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
    const scenePass = pass(mainScene, camera);
    const colorTex = scenePass.getTextureNode('output');
    const depthTex = scenePass.getTextureNode('depth');
    const exposureU = uniform(1.1);

    const b0 = rtt(
      Fn(() => {
        const q = uv();
        const sz = vec2(textureSize(colorTex, 0));
        const col = colorTex.sample(q).rgb.div(sz.x.max(1.0));
        return vec4(col, 1.0);
      })(),
    );
    b0.setResolutionScale(0.25);

    const output = Fn(() => {
      const q = screenUV;
      const d = depthTex.sample(q).r;
      const vz = perspectiveDepthToViewZ(d, cameraNear, cameraFar).negate();
      const n = mx_noise_float(vec3(q.mul(4.0), float(1.0)));
      const hdr = colorTex.sample(q).rgb.add(b0.sample(q).rgb).mul(exposureU);
      const masked = select(vz.greaterThan(0.0), hdr.add(n.mul(0.01)), vec3(0.0));
      return vec4(log2(masked.max(0.0001)), 1.0);
    })();

    const calls: ThreePostProcessing[] = [];
    const fakeRenderer = {
      toneMapping: NoToneMapping,
      toneMappingExposure: 1.0,
      [renderThreePostProcessing](_s: unknown, _c: unknown, post: ThreePostProcessing) {
        calls.push(post);
      },
    } as unknown as WebGPURenderer;

    const pipeline = new RenderPipeline(fakeRenderer, output);
    pipeline.outputColorTransform = false;
    pipeline.render();

    expect(calls).toHaveLength(1);
    const graph = calls[0]?.tslPostGraph;
    expect(graph).toBeDefined();
    expect(graph?.outputColorTransform).toBe(false);
    expect(graph?.passes).toHaveLength(2);
    expect(graph?.passes[0]?.scale).toBe(0.25);
    expect(graph?.passes[0]?.wgsl).toContain('textureDimensions(');
    expect(graph?.passes[1]?.usesDepth).toBe(true);
    expect(graph?.passes[1]?.wgsl).toContain('texture_depth_2d');
    expect(graph?.passes[1]?.wgsl).toContain('fn fs_main(');
    expect(graph?.passes[1]?.kind).toBe('wgsl-builder');
    if (graph?.passes[1]?.kind === 'wgsl-builder') {
      expect(graph.passes[1].wgslMsaa).toContain('texture_depth_multisampled_2d');
      expect(graph.passes[1].compiled.bindings.some((b) => b.kind === 'uniforms-group')).toBe(true);
    }
    pipeline.dispose();
  });

  it('records deduplicated compatibility diagnostics across TSL post, material, and geometry boundaries', () => {
    const ledger = new DirectCompatibilityLedger();
    const scene = new Scene();
    const volScene = new Scene();
    volScene.name = 'volumetric-cones';
    const camera = new PerspectiveCamera(60, 1, 0.1, 100);
    const mainPass = pass(scene, camera);
    const secPass = pass(volScene, camera);
    const out = Fn(() => mainPass.getTextureNode('output').add(secPass.getTextureNode('normal')))();
    const compiled = compileDirectTslPostGraph(out, true, ledger);
    expect(compiled).toBeDefined();

    // Wave E promoted iridescence, displacementMap, and vertexNode to first-class supported channels.
    const promotedLedger = new DirectCompatibilityLedger();
    auditDirectMaterialCold(
      {
        name: 'CarPaint',
        type: 'MeshPhysicalMaterial',
        iridescence: 0.8,
        displacementMap: new Texture(),
        isNodeMaterial: true,
        vertexNode: {},
      },
      promotedLedger,
    );
    expect(promotedLedger.snapshot().totalIssueBuckets).toBe(0);

    auditDirectMaterialCold(
      {
        name: 'LegacyUnsupported',
        type: 'MeshPhysicalMaterial',
        dispersion: 0.5,
        isNodeMaterial: true,
        geometryNode: {},
      },
      ledger,
    );
    auditDirectGeometryCold(
      {
        name: 'LampCones',
        type: 'BufferGeometry',
        attributes: {
          position: {},
          aBeamColor: { isInstancedBufferAttribute: true },
        },
      },
      ledger,
    );

    const unsupportedNodeMat = new MeshStandardNodeMaterial();
    unsupportedNodeMat.name = 'BadTslMat';
    (unsupportedNodeMat as unknown as { colorNode: unknown }).colorNode = {
      isNode: true,
      constructor: { name: 'CustomUnsupportedNode' },
    };
    expect(prepareDirectNodeSurface(unsupportedNodeMat, false, ledger)).toBeUndefined();

    const report = ledger.snapshot();
    expect(report.droppedBuckets).toBeGreaterThanOrEqual(2);
    expect(report.degradedBuckets).toBeGreaterThanOrEqual(3);
    expect(report.issues.some((i) => i.code === 'secondary-pass-node-dropped')).toBe(true);
    expect(report.issues.some((i) => i.code === 'instanced-buffer-attribute')).toBe(true);
    expect(report.issues.some((i) => i.code === 'unsupported-physical-channel')).toBe(true);
    expect(report.issues.some((i) => i.code === 'unhandled-node-slot')).toBe(true);
    expect(
      report.issues.some(
        (i) =>
          i.subsystem === 'tsl-material' &&
          i.sampleOwners.includes('MeshStandardNodeMaterial(BadTslMat)'),
      ),
    ).toBe(true);

    ledger.clear();
    expect(ledger.snapshot().totalIssueBuckets).toBe(0);
  });

  it('supports ScreenNode viewportUV in TSL post and promotes standard materials with nested normalMap and aoNode', () => {
    const ledger = new DirectCompatibilityLedger();
    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 1, 0.1, 100);
    const mainPass = pass(scene, camera);
    const out = Fn(() => {
      const c = mainPass.getTextureNode('output').sample(viewportUV);
      const m = mat3(vec3(1, 0, 0), vec3(0, 1, 0), vec3(0, 0, 1));
      return vec4(m.mul(c.rgb), float(1));
    })();
    const compiled = compileDirectTslPostGraph(out, true, ledger);
    expect(compiled).toBeDefined();
    expect(compiled?.passes[0]?.wgsl).toContain('fragCoord');
    expect(compiled?.passes[0]?.wgsl).toContain('mat3x3<f32>(');
    expect(ledger.snapshot().totalIssueBuckets).toBe(0);

    const stdMat = new MeshStandardMaterial();
    stdMat.name = 'PromotedFoliage';
    const nTex = new Texture();
    const leafTint = Fn(([p]: [ReturnType<typeof vec3>]) => {
      const c = vec3(0.2, 0.6, 0.1).toVar();
      If(p.y.greaterThan(0.0), () => {
        c.assign(vec3(0.3, 0.75, 0.15));
      });
      return c;
    });
    (stdMat as unknown as Record<string, unknown>).colorNode = leafTint(positionWorld);
    (stdMat as unknown as Record<string, unknown>).normalNode = select(
      frontFacing,
      mix(normalMap(texture(nTex)), normalWorld, float(0.35)),
      normalWorld.negate(),
    );
    (stdMat as unknown as Record<string, unknown>).aoNode = float(0.85);
    (stdMat as unknown as Record<string, unknown>).positionNode = positionLocal.add(
      vec3(0.0, 0.1, 0.0),
    );
    const plan = prepareDirectNodeSurface(stdMat, false, ledger);
    expect(plan).toBeDefined();
    expect(plan?.wgsl).toContain('TBNViewMatrix');
    expect(plan?.wgsl).toContain('dpdx(');
    expect(plan?.wgsl).not.toContain('v_tangentView');
    expect(plan?.wgsl).toContain('forgeax_tsl_eval(');
    expect(plan?.wgsl).toContain('forgeax_tsl_position(');
    expect(plan?.wgsl).toContain('is_front');
    expect(plan?.wgsl).toContain('ao = clamp(');
    expect(ledger.snapshot().totalIssueBuckets).toBe(0);
  });

  it('compiles imperative TSL post graphs (If/ElseIf/Else, Loop/Break, uniformArray, mat4) via WGSLNodeBuilder', () => {
    const ledger = new DirectCompatibilityLedger();
    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 1, 0.1, 100);
    const mainPass = pass(scene, camera);
    const colorTex = mainPass.getTextureNode('output');
    const uFringe = uniform(0.0);
    const uCount = uniform(4, 'int');
    const uProj = uniform(new Matrix4());
    const uLights = uniformArray([new Vector4(1, 2, 3, 0.5), new Vector4(4, 5, 6, 0.5)], 'vec4');

    const out = Fn(() => {
      const cVar = vec3(0, 0, 0).toVar();
      If(abs(uFringe).lessThan(1e-5), () => {
        cVar.assign(colorTex.sample(viewportUV).rgb);
      })
        .ElseIf(uFringe.greaterThan(0.5), () => {
          cVar.assign(colorTex.sample(viewportUV).rgb.mul(2.0));
        })
        .Else(() => {
          cVar.assign(colorTex.sample(viewportUV).rgb.mul(0.5));
        });
      Loop({ start: int(0), end: int(2), type: 'int', condition: '<' }, ({ i }) => {
        If(i.greaterThanEqual(uCount), () => {
          Break();
        });
        const l = uLights.element(i);
        cVar.addAssign(uProj.mul(vec4(l.xyz, 1.0)).xyz.mul(l.w));
      });
      const alphaVar = float(0.5).toVar();
      alphaVar.addAssign(0.5);
      return vec4(cVar, alphaVar);
    })();

    const compiled = compileDirectTslPostGraph(out, false, ledger);
    expect(compiled).toBeDefined();
    const pass0 = compiled?.passes[0];
    expect(pass0?.kind).toBe('wgsl-builder');
    expect(pass0?.wgsl).toContain('for (');
    expect(pass0?.wgsl).toContain('break;');
    expect(pass0?.wgsl).toContain('mat4x4<f32>');
    if (pass0?.kind === 'wgsl-builder') {
      expect(pass0.compiled.bindings.some((b) => b.kind === 'uniform-buffer')).toBe(true);
    }
    expect(ledger.snapshot().totalIssueBuckets).toBe(0);
  });

  it('compiles 6-texture splatting, vertex-stage textures, and read-only storage buffers via custom @group(1)', () => {
    const ledger = new DirectCompatibilityLedger();

    // 1. 6-texture terrain splatting (splat + 5 layers)
    const splatMat = new MeshStandardNodeMaterial();
    const tSplat = new Texture();
    const layers = [new Texture(), new Texture(), new Texture(), new Texture(), new Texture()];
    const w = texture(tSplat, uv());
    const blended = texture(layers[0] as Texture, uv())
      .rgb.mul(w.r)
      .add(texture(layers[1] as Texture, uv()).rgb.mul(w.g))
      .add(texture(layers[2] as Texture, uv()).rgb.mul(w.b))
      .add(texture(layers[3] as Texture, uv()).rgb.mul(w.a))
      .add(texture(layers[4] as Texture, uv()).rgb.mul(float(1.0).sub(w.a)));
    splatMat.colorNode = vec4(blended, 1.0);
    const splatPlan = prepareDirectNodeSurface(splatMat, false, ledger);
    expect(splatPlan).toBeDefined();
    expect(splatPlan?.customMaterialLayout).toBeDefined();
    expect(
      splatPlan?.customMaterialLayout?.some((e) => e.binding === 7 && e.kind === 'texture-2d'),
    ).toBe(true);
    expect(splatPlan?.wgsl).toContain('@group(1) @binding(7) var t_tsl_5: texture_2d<f32>;');
    if (splatPlan !== undefined) {
      const bound = readDirectNodeSurfaceTextures(splatPlan);
      expect(bound.length).toBeGreaterThanOrEqual(6);
      expect(bound[5]).toBeDefined();
    }

    // 2. Vertex-stage texture sampling
    const vsTexMat = new MeshStandardNodeMaterial();
    const heightTex = new Texture();
    vsTexMat.positionNode = positionLocal.add(
      vec3(float(0.0), texture(heightTex, uv()).r.mul(2.0), float(0.0)),
    );
    const vsTexPlan = prepareDirectNodeSurface(vsTexMat, false, ledger);
    expect(vsTexPlan).toBeDefined();
    expect(vsTexPlan?.customMaterialLayout).toBeDefined();
    expect(
      vsTexPlan?.customMaterialLayout?.some(
        (e) => e.binding === 1 && e.visibility === 'vertex-fragment',
      ),
    ).toBe(true);
    expect(
      vsTexPlan?.customMaterialLayout?.some(
        (e) =>
          e.binding === 2 && e.kind === 'sampler-filtering' && e.visibility === 'vertex-fragment',
      ),
    ).toBe(true);

    // 3. Read-only storage buffers + per-mesh reference(_visBase) + normalLocal + instanceColor
    const resMatAttr = new StorageBufferAttribute(new Float32Array(16 * 4), 16);
    const resColAttr = new StorageBufferAttribute(new Float32Array(4 * 4), 4);
    const visIdAttr = new StorageBufferAttribute(new Uint32Array(16), 1);
    const resMatNode = storage(resMatAttr, 'mat4', 4).toReadOnly();
    const resColNode = storage(resColAttr, 'vec4', 4).toReadOnly();
    const visIdNode = storage(visIdAttr, 'uint', 16).toReadOnly();
    const uVisBase = reference('_visBase', 'uint');

    const resMat = new MeshStandardNodeMaterial();
    resMat.positionNode = Fn(() => {
      const slotId = visIdNode.element(uVisBase.add(instanceIndex));
      const m4 = resMatNode.element(slotId);
      positionLocal.assign(m4.mul(positionLocal).xyz);
      normalLocal.assign(transformNormal(normalLocal, m4));
      instanceColor.assign(resColNode.element(slotId).xyz);
      return positionLocal;
    })();
    resMat.colorNode = vec4(materialColor).mul(vec4(instanceColor, 1.0));
    const resPlan = prepareDirectNodeSurface(resMat, false, ledger);
    expect(resPlan).toBeDefined();
    expect(resPlan?.storageBindings).toHaveLength(3);
    expect(resPlan?.objectRefProp).toBe('_visBase');
    expect(
      resPlan?.customMaterialLayout?.filter((e) => e.kind === 'read-only-storage-buffer'),
    ).toHaveLength(3);
    expect(resPlan?.wgsl).toContain('var<storage, read> s_tsl_buf_0');
    expect(resPlan?.wgsl).toContain('local_n = _tsl_pos_out.normal;');
    expect(resPlan?.wgsl).toContain('u32(max(obj_ref_val, 0.0) + 0.5)');
    expect(ledger.snapshot().totalIssueBuckets).toBe(0);
  });

  it('propagates offscreen RenderTarget viewport size to viewportUV surfaces and compiles secondary instanced PassNodes', () => {
    const ledger = new DirectCompatibilityLedger();

    // 1. Offscreen RenderTarget viewport size propagation (e.g. 192x96 SkyLUT using viewportUV)
    const skyLutMat = new MeshBasicNodeMaterial();
    skyLutMat.colorNode = vec4(viewportUV.x, viewportUV.y, float(0.0), float(1.0));
    const skyPlan = prepareDirectNodeSurface(skyLutMat, false, ledger);
    expect(skyPlan).toBeDefined();
    if (skyPlan !== undefined) {
      const extra = new Float32Array(skyPlan.extraVec4Count * 4);
      packDirectNodeSurfaceExtraParams(
        skyLutMat,
        skyPlan,
        0,
        extra,
        undefined,
        192,
        96,
        [0, 0, 192, 96],
      );
      const bufSize = new Vector2();
      const vp = new Vector4();
      skyPlan.host.renderer.getDrawingBufferSize(bufSize);
      skyPlan.host.renderer.getViewport(vp);
      expect([bufSize.x, bufSize.y]).toEqual([192, 96]);
      expect([vp.x, vp.y, vp.z, vp.w]).toEqual([0, 0, 192, 96]);
    }

    // 2. Secondary PassNode containing an InstancedMesh with custom InstancedBufferAttributes + primary depth sampling
    const mainScene = new Scene();
    const volScene = new Scene();
    volScene.name = 'volumetric-cones';
    const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
    camera.updateMatrixWorld();
    const mainPass = pass(mainScene, camera);
    const depthTex = mainPass.getTextureNode('depth');

    const geo = new BoxGeometry(1, 1, 1);
    geo.setAttribute(
      'aBeamColor',
      new InstancedBufferAttribute(new Float32Array([1, 0.5, 0.2, 0.8, 0.2, 0.6, 1.0, 0.5]), 4),
    );
    const volMat = new MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: AdditiveBlending,
    });
    const aBeamColor = attribute('aBeamColor', 'vec4');
    volMat.colorNode = Fn(() => {
      const d = depthTex.sample(screenUV).r;
      return vec4(aBeamColor.rgb.mul(d), aBeamColor.a);
    })();
    const im = new InstancedMesh(geo, volMat, 2);
    im.setMatrixAt(0, new Matrix4().makeTranslation(1, 2, 3));
    im.setMatrixAt(1, new Matrix4().makeTranslation(-1, 2, 3));
    volScene.add(im);

    const volPass = pass(volScene, camera);
    volPass.setResolutionScale(0.5);
    const out = Fn(() => mainPass.getTextureNode('output').add(volPass.getTextureNode('output')))();
    const compiled = compileDirectTslPostGraph(out, true, ledger);
    expect(compiled).toBeDefined();
    expect(ledger.snapshot().droppedBuckets).toBe(0);
    const scenePass = compiled?.passes.find((p) => p.kind === 'scene-pass');
    expect(scenePass).toBeDefined();
    if (scenePass?.kind === 'scene-pass') {
      expect(scenePass.scale).toBeCloseTo(0.5, 3);
      expect(scenePass.draws).toHaveLength(1);
      const draw = scenePass.draws[0];
      expect(draw?.compiled.isInstanced).toBe(true);
      expect(draw?.compiled.instancedSlots.some((s) => s.name === 'aBeamColor')).toBe(true);
      expect(draw?.compiled.wgsl).toContain('forgeax_inst_data');
      expect(draw?.compiled.wgsl).toContain('fn vs_main(');
      expect(draw?.compiled.wgsl).toContain('fn fs_main(');
      expect(draw?.compiledMsaa?.wgsl).toContain('texture_depth_multisampled_2d');
      expect(draw?.compiled.renderStateBits).toBe((1 << 6) | (3 << 1) | (1 << 3));
      if (draw !== undefined) {
        const packed = packSceneDrawInstancedData(draw.compiled, 2);
        expect(packed.every((v) => Number.isFinite(v))).toBe(true);
        const col3Idx = draw.compiled.instancedSlots.findIndex((s) => s.name === 'nodeAttribute3');
        if (col3Idx >= 0) {
          expect(Array.from(packed.subarray(col3Idx * 4, col3Idx * 4 + 4))).toEqual([1, 2, 3, 1]);
          const stride = draw.compiled.instancedSlots.length;
          expect(
            Array.from(packed.subarray((stride + col3Idx) * 4, (stride + col3Idx) * 4 + 4)),
          ).toEqual([-1, 2, 3, 1]);
        }
      }
    }
  });

  it('honors per-light shadow.autoUpdate and clears shadow.needsUpdate across multiple shadow lights', () => {
    const sun = new DirectionalLight(0xfff6ea, 5);
    sun.castShadow = true;
    sun.shadow.autoUpdate = false;
    sun.shadow.needsUpdate = true;
    const farSun = new DirectionalLight(0x000000, 1);
    farSun.castShadow = true;
    farSun.shadow.autoUpdate = false;
    farSun.shadow.needsUpdate = true;

    const collected = createCollectedThreeLights();
    collected.directional.push(sun, farSun);
    const pending: DirectShadowLightLike[] = [];

    // Disabled shadowMap never clears needsUpdate.
    const disabled = evaluateDirectShadowUpdates(collected, false, true, pending);
    expect(disabled).toEqual({ skipShadowRender: false, forceRevisionBump: false });
    expect(pending).toHaveLength(0);
    expect(sun.shadow.needsUpdate).toBe(true);
    expect(farSun.shadow.needsUpdate).toBe(true);

    // Paused renderer-level shadowMapAutoUpdate skips render and preserves needsUpdate.
    const paused = evaluateDirectShadowUpdates(collected, true, false, pending);
    expect(paused).toEqual({ skipShadowRender: true, forceRevisionBump: false });
    expect(pending).toHaveLength(0);
    expect(sun.shadow.needsUpdate).toBe(true);

    // Active shadowMap renders and clears needsUpdate on every shadow-casting light.
    const active = evaluateDirectShadowUpdates(collected, true, true, pending);
    expect(active).toEqual({ skipShadowRender: false, forceRevisionBump: true });
    expect(pending).toEqual([sun, farSun]);
    clearPendingShadowUpdates(pending);
    expect(sun.shadow.needsUpdate).toBe(false);
    expect(farSun.shadow.needsUpdate).toBe(false);

    // Next frame with autoUpdate=false and needsUpdate=false skips shadow render.
    const idle = evaluateDirectShadowUpdates(collected, true, true, pending);
    expect(idle).toEqual({ skipShadowRender: true, forceRevisionBump: false });
    expect(pending).toHaveLength(0);

    // Re-enabling autoUpdate on any light resumes shadow updates.
    sun.shadow.autoUpdate = true;
    const auto = evaluateDirectShadowUpdates(collected, true, true, pending);
    expect(auto).toEqual({ skipShadowRender: false, forceRevisionBump: false });
  });

  it('remaps copied WebGL [-1,1] projectionMatrix to WebGPU [0,1] across Perspective, Orthographic, ArrayCamera, and Reflector while leaving valid WebGPU/custom matrices untouched', () => {
    const canvas = { width: 1280, height: 720 } as unknown as HTMLCanvasElement;
    const renderer = new WebGPURenderer({
      canvas,
      forgeax: { headless: true },
    });
    const sync = (
      renderer as unknown as {
        syncCameraCoordinateSystem: (
          camera: PerspectiveCamera | OrthographicCamera | ArrayCamera,
        ) => void;
      }
    ).syncCameraCoordinateSystem.bind(renderer);

    // 1. PerspectiveCamera (prisonShipV2 scenario: artCamera already WebGPU, projectionMatrix copied from unrendered WebGL gameCamera).
    const gameCam = new PerspectiveCamera(60, 16 / 9, 0.1, 9000);
    gameCam.setViewOffset(1280, 720, 12, -8, 1280, 720);
    expect(gameCam.coordinateSystem).toBe(WebGLCoordinateSystem);

    const artCam = new PerspectiveCamera(60, 16 / 9, 0.1, 9000);
    sync(artCam);
    expect(artCam.coordinateSystem).toBe(WebGPUCoordinateSystem);

    const refGpuCam = new PerspectiveCamera(60, 16 / 9, 0.1, 9000);
    refGpuCam.coordinateSystem = WebGPUCoordinateSystem;
    refGpuCam.setViewOffset(1280, 720, 12, -8, 1280, 720);

    // Overwrite artCam.projectionMatrix with WebGL [-1,1] matrix (m[14] ~ -0.2 instead of -0.1).
    artCam.projectionMatrix.copy(gameCam.projectionMatrix);
    artCam.projectionMatrixInverse.copy(gameCam.projectionMatrixInverse);
    expect(artCam.projectionMatrix.elements[14]).toBeCloseTo(-0.20000222, 6);

    sync(artCam);
    for (let i = 0; i < 16; i++) {
      expect(artCam.projectionMatrix.elements[i]).toBeCloseTo(
        refGpuCam.projectionMatrix.elements[i] as number,
        5,
      );
      expect(artCam.projectionMatrixInverse.elements[i]).toBeCloseTo(
        refGpuCam.projectionMatrixInverse.elements[i] as number,
        4,
      );
    }
    // Strictly idempotent: repeated sync never double-transforms a WebGPU matrix.
    const snapPersp = Array.from(artCam.projectionMatrix.elements);
    sync(artCam);
    sync(artCam);
    expect(Array.from(artCam.projectionMatrix.elements)).toEqual(snapPersp);

    // 2. OrthographicCamera: copied WebGL [-1,1] matrix remapped cleanly and idempotently.
    const glOrtho = new OrthographicCamera(-20, 20, 15, -15, -10, 190);
    const gpuOrtho = new OrthographicCamera(-20, 20, 15, -15, -10, 190);
    sync(gpuOrtho);
    const refGpuOrtho = new OrthographicCamera(-20, 20, 15, -15, -10, 190);
    refGpuOrtho.coordinateSystem = WebGPUCoordinateSystem;
    refGpuOrtho.updateProjectionMatrix();

    gpuOrtho.projectionMatrix.copy(glOrtho.projectionMatrix);
    gpuOrtho.projectionMatrixInverse.copy(glOrtho.projectionMatrixInverse);
    sync(gpuOrtho);
    for (let i = 0; i < 16; i++) {
      expect(gpuOrtho.projectionMatrix.elements[i]).toBeCloseTo(
        refGpuOrtho.projectionMatrix.elements[i] as number,
        6,
      );
      expect(gpuOrtho.projectionMatrixInverse.elements[i]).toBeCloseTo(
        refGpuOrtho.projectionMatrixInverse.elements[i] as number,
        5,
      );
    }
    const snapOrtho = Array.from(gpuOrtho.projectionMatrix.elements);
    sync(gpuOrtho);
    expect(Array.from(gpuOrtho.projectionMatrix.elements)).toEqual(snapOrtho);

    // 3. ArrayCamera: sub-cameras get both initial WebGPU update and copied-WebGL remap.
    const subA = new PerspectiveCamera(50, 1, 0.5, 500);
    const subB = new PerspectiveCamera(50, 1, 0.5, 500);
    const arrayCam = new ArrayCamera([subA, subB]);
    sync(arrayCam);
    expect(subA.coordinateSystem).toBe(WebGPUCoordinateSystem);
    expect(subB.coordinateSystem).toBe(WebGPUCoordinateSystem);
    expect(subB.projectionMatrix.elements[14]).toBeCloseTo(-(500 * 0.5) / (500 - 0.5), 5);
    const glSubSrc = new PerspectiveCamera(50, 1, 0.5, 500);
    subB.projectionMatrix.copy(glSubSrc.projectionMatrix);
    sync(arrayCam);
    expect(subB.projectionMatrix.elements[14]).toBeCloseTo(-(500 * 0.5) / (500 - 0.5), 5);

    // 4. Negative controls: oblique Reflector clip matrix, reversed-Z, and infinite-far stay untouched.
    const obliqueCam = new PerspectiveCamera(60, 16 / 9, 0.1, 9000);
    obliqueCam.coordinateSystem = WebGPUCoordinateSystem;
    obliqueCam.updateProjectionMatrix();
    obliqueCam.projectionMatrix.elements[2] = 0.08;
    obliqueCam.projectionMatrix.elements[6] = -0.22;
    obliqueCam.projectionMatrix.elements[10] = -(9000 + 0.1) / (9000 - 0.1);
    obliqueCam.projectionMatrix.elements[14] = -(2 * 9000 * 0.1) / (9000 - 0.1);
    const snapOblique = Array.from(obliqueCam.projectionMatrix.elements);
    sync(obliqueCam);
    expect(Array.from(obliqueCam.projectionMatrix.elements)).toEqual(snapOblique);

    const revZCam = new PerspectiveCamera(60, 16 / 9, 0.1, 9000);
    revZCam.coordinateSystem = WebGPUCoordinateSystem;
    revZCam.updateProjectionMatrix();
    revZCam.projectionMatrix.elements[10] = 0.1 / (9000 - 0.1);
    revZCam.projectionMatrix.elements[14] = (9000 * 0.1) / (9000 - 0.1);
    const snapRevZ = Array.from(revZCam.projectionMatrix.elements);
    sync(revZCam);
    expect(Array.from(revZCam.projectionMatrix.elements)).toEqual(snapRevZ);

    const infFarCam = new PerspectiveCamera(60, 16 / 9, 0.1, 9000);
    infFarCam.coordinateSystem = WebGPUCoordinateSystem;
    infFarCam.updateProjectionMatrix();
    infFarCam.projectionMatrix.elements[10] = -1;
    infFarCam.projectionMatrix.elements[14] = -0.1;
    const snapInf = Array.from(infFarCam.projectionMatrix.elements);
    sync(infFarCam);
    expect(Array.from(infFarCam.projectionMatrix.elements)).toEqual(snapInf);

    // 5. Reflector update path receives already-normalized WebGPU matrix even after WebGL copy.
    const observedM14: number[] = [];
    const fakeReflectorBase = {
      target: { updateWorldMatrix: vi.fn() },
      updateBefore: ({ camera }: { camera: PerspectiveCamera }) => {
        observedM14.push(camera.projectionMatrix.elements[14] as number);
      },
    };
    const fakeHost = {
      resolveSceneReflectors: () => new Map([[fakeReflectorBase, {}]]),
    };
    artCam.projectionMatrix.copy(gameCam.projectionMatrix);
    (
      renderer as unknown as {
        updateDirectReflectors: (host: unknown, scene: Scene, camera: PerspectiveCamera) => void;
      }
    ).updateDirectReflectors(fakeHost, new Scene(), artCam);
    expect(observedM14).toHaveLength(1);
    expect(observedM14[0]).toBeCloseTo(refGpuCam.projectionMatrix.elements[14] as number, 5);

    void renderer.dispose();
  });

  it('plumbs GTAO thickness from RenderPipeline outputNode into ThreePostProcessing.ao.thickness', () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(50, 16 / 9, 0.1, 100);
    const scenePass = pass(scene, camera);
    const fakeGtaoNode = {
      type: 'GTAONode',
      isGTAONode: true,
      radius: { value: 0.95 },
      thickness: { value: 0.45 },
      scale: { value: 1.65 },
      samples: { value: 12 },
      resolutionScale: 0.5,
      textureNode: scenePass,
    };
    const captured: { post?: ThreePostProcessing } = {};
    const fakeRenderer = {
      toneMapping: ACESFilmicToneMapping,
      toneMappingExposure: 1.0,
      [renderThreePostProcessing](
        _scene: Scene,
        _camera: PerspectiveCamera,
        post: ThreePostProcessing,
      ) {
        captured.post = post;
      },
    } as unknown as WebGPURenderer;
    const pipe = new RenderPipeline(fakeRenderer, {
      inputNode: scenePass,
      textureNode: fakeGtaoNode,
    });
    pipe.render();
    expect(captured.post?.ao).toBeDefined();
    expect(captured.post?.ao?.radius).toBeCloseTo(0.95, 5);
    expect(captured.post?.ao?.thickness).toBeCloseTo(0.45, 5);
    expect(captured.post?.ao?.intensity).toBeCloseTo(1.65, 5);
    expect(captured.post?.ao?.samples).toBe(12);
    expect(captured.post?.ao?.downsample).toBe(true);
  });
});
