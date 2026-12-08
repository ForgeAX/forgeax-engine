import {
  AdditiveBlending,
  BoxGeometry,
  DataTexture,
  DataUtils,
  DirectionalLight,
  HalfFloatType,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MeshStandardMaterial,
  NoToneMapping,
  PerspectiveCamera,
  RGBAFormat,
  Scene,
  Texture,
  Vector2,
  Vector4,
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

    auditDirectMaterialCold(
      {
        name: 'CarPaint',
        type: 'MeshPhysicalMaterial',
        iridescence: 0.8,
        bumpMap: new Texture(),
        isNodeMaterial: true,
        vertexNode: {},
      },
      ledger,
      () => false,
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
    expect(report.degradedBuckets).toBeGreaterThanOrEqual(4);
    expect(report.issues.some((i) => i.code === 'secondary-pass-node-dropped')).toBe(true);
    expect(report.issues.some((i) => i.code === 'instanced-buffer-attribute')).toBe(true);
    expect(report.issues.some((i) => i.code === 'unsupported-physical-channel')).toBe(true);
    expect(report.issues.some((i) => i.code === 'unsupported-map')).toBe(true);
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
});
