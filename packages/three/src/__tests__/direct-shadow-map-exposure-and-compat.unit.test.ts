import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import {
  BoxGeometry,
  Color,
  DepthTexture,
  DirectionalLight,
  Float32BufferAttribute,
  LessEqualCompare,
  Mesh,
  MeshStandardMaterial,
  NoToneMapping,
  PCFShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
} from 'three/src/Three.Core.js';
import {
  attribute,
  diffuseColor,
  Fn,
  float,
  mix,
  normalView,
  pass,
  positionGeometry,
  positionLocal,
  texture,
  uniform,
  uv,
  varyingProperty,
  vec2,
  vec3,
  vec4,
} from 'three/src/Three.TSL.js';
import {
  LightingModel,
  MeshLambertNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshSSSNodeMaterial,
  PhysicalLightingModel,
} from 'three/src/Three.WebGPU.js';
import { describe, expect, it } from 'vitest';
import { auditDirectMaterialCold, DirectCompatibilityLedger } from '../direct/direct-compat-ledger';
import { prepareDirectNodeSurface } from '../direct/direct-node-surface';
import { compileDirectTslPostGraph } from '../direct/direct-tsl-post-compiler';
import { PostProcessing, WebGPURenderer } from '../index';

describe('Direct-kernel primary directional shadow map exposure & TSL compat', () => {
  it('exposes single-tile primary light.shadow.map & shadow.matrix across tiled shadow atlases for live TSL volumetric post-passes', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 128;
    const height = 128;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
      antialias: false,
    });
    await renderer.init();
    renderer.setSize(width, height, false);
    renderer.toneMapping = NoToneMapping;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;

    const scene = new Scene();
    scene.background = new Color(0x000000);
    const camera = new PerspectiveCamera(50, 1, 0.5, 100);
    camera.position.set(0, 4, 10);
    camera.lookAt(0, 0, 0);

    // Primary directional sun + auxiliary shadow-only cascade to force a tiled 2x1 shadow atlas.
    const sun = new DirectionalLight(0xffffff, 2.0);
    sun.position.set(0, 10, 0);
    sun.target.position.set(0, 0, 0);
    sun.castShadow = true;
    sun.shadow.mapSize.set(256, 256);
    sun.shadow.camera.left = -10;
    sun.shadow.camera.right = 10;
    sun.shadow.camera.top = 10;
    sun.shadow.camera.bottom = -10;
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 30;
    sun.shadow.camera.updateProjectionMatrix();
    scene.add(sun, sun.target);

    const farSun = new DirectionalLight(0xffffff, 0.5);
    farSun.position.set(0, 20, 0);
    farSun.target.position.set(0, 0, 0);
    farSun.castShadow = true;
    farSun.userData.shadowOnly = true;
    farSun.shadow.mapSize.set(256, 256);
    farSun.shadow.camera.left = -40;
    farSun.shadow.camera.right = 40;
    farSun.shadow.camera.top = 40;
    farSun.shadow.camera.bottom = -40;
    farSun.shadow.camera.near = 1;
    farSun.shadow.camera.far = 60;
    farSun.shadow.camera.updateProjectionMatrix();
    scene.add(farSun, farSun.target);

    // Tall occluder covering only the left half (x in [-6, -1]) at y=4, leaving right half (x in [+1, +6]) lit.
    const occluder = new Mesh(
      new BoxGeometry(5, 1, 8),
      new MeshStandardMaterial({ color: 0x888888, roughness: 0.8 }),
    );
    occluder.position.set(-3.5, 4, 0);
    occluder.castShadow = true;
    occluder.receiveShadow = true;
    scene.add(occluder);

    const floor = new Mesh(
      new PlaneGeometry(20, 20),
      new MeshStandardMaterial({ color: 0x555555, roughness: 0.9 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    scene.add(floor);

    // Exact volumetric post-pass contract: start with a 1x1 placeholder DepthTexture,
    // then swap `tShadow.value = sun.shadow.map.depthTexture` live once populated!
    const placeholderDepth = new DepthTexture(1, 1);
    placeholderDepth.compareFunction = LessEqualCompare;
    const tShadow = texture(placeholderDepth);
    const uShadowMatrix = uniform(sun.shadow.matrix);
    const uShadowOn = uniform(0);

    const scenePass = pass(scene, camera);
    const postOut = Fn(() => {
      const q = uv();
      // Sample world plane y=1 across x in [-6, +6] (left half under occluder, right half open sky).
      const worldP = vec3(q.x.mul(12.0).sub(6.0), float(1.0), float(0.0));
      const s4 = uShadowMatrix.mul(vec4(worldP, 1.0));
      const s = s4.xyz.div(s4.w);
      const lit = mix(
        float(1.0),
        tShadow.sample(vec2(s.x, float(1.0).sub(s.y))).compare(s.z.sub(0.002)),
        uShadowOn,
      );
      // Reference scene color weakly so the primary scene pass stays active in the DAG.
      const base = scenePass.getTextureNode().sample(q).rgb.mul(0.0);
      return vec4(base.add(vec3(lit, lit, lit)), 1.0);
    })();

    const post = new PostProcessing(renderer, postOut);
    post.outputColorTransform = false;

    try {
      const plan = compileDirectTslPostGraph(postOut, false, undefined, NoToneMapping);
      if (!plan) throw new Error('expected compiled TSL post graph');
      const harness = renderer as unknown as {
        readyDirect(): {
          renderAndReadback(
            s: Scene,
            c: PerspectiveCamera,
            o: Record<string, unknown>,
          ): Promise<{ readonly pixels: Uint8Array }>;
        };
        buildDirectRenderOptions(
          h: unknown,
          s: Scene,
          c: PerspectiveCamera,
        ): Record<string, unknown>;
      };
      const host = harness.readyDirect();
      const opts = {
        ...harness.buildDirectRenderOptions(host, scene, camera),
        tslPostGraph: plan,
      };

      // Frame 1: renders tiled 2x1 shadow atlas + extracts square tile 0 and populates sun.shadow.map & sun.shadow.matrix.
      post.render();
      expect(sun.shadow.map).not.toBeNull();
      expect(sun.shadow.map?.width).toBeGreaterThanOrEqual(256);
      expect(sun.shadow.map?.height).toBe(sun.shadow.map?.width);
      expect(sun.shadow.map?.depthTexture).toBeDefined();
      const graphInfo = renderer.getKernelSceneRenderer()?.inspectGraph();
      expect(graphInfo?.passes.some((p) => p.name === 'standard-primary-shadow-extract')).toBe(
        true,
      );

      // Frame 2: swap placeholder TextureNode.value live to sun.shadow.map.depthTexture!
      if (sun.shadow.map?.depthTexture) {
        tShadow.value = sun.shadow.map.depthTexture;
        uShadowOn.value = 1;
      }
      const rb = await host.renderAndReadback(scene, camera, opts);
      const px = rb.pixels;
      // Left quarter (x = -3.0, under occluder) must be shadowed (lit ~ 0).
      // Right quarter (x = +3.0, open to sun) must be lit (lit ~ 1).
      const row = Math.floor(height / 2);
      const leftIdx = (row * width + Math.floor(width * 0.25)) * 4;
      const rightIdx = (row * width + Math.floor(width * 0.75)) * 4;
      const leftR = px[leftIdx] as number;
      const rightR = px[rightIdx] as number;
      expect(leftR).toBeLessThan(30);
      expect(rightR).toBeGreaterThan(225);

      // Trim pool textures and verify clean proxy unbinding + re-acquisition on next frame.
      renderer.getKernelSceneRenderer()?.trimPoolTextures();
      expect(sun.shadow.map).toBeNull();
      uShadowOn.value = 0;
      post.render();
      expect(sun.shadow.map).not.toBeNull();
    } finally {
      post.dispose();
      placeholderDepth.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('lowers custom LightingModel shared vertex varyings (varyingProperty & custom attributes) with zero compat issues', () => {
    const geo = new BoxGeometry(1, 1, 1);
    const nV = geo.attributes.position.count;
    geo.setAttribute('aParams', new Float32BufferAttribute(new Float32Array(nV * 4).fill(0.5), 4));

    class BladeLightingModel extends LightingModel {
      override direct(
        {
          lightDirection,
          lightColor,
          reflectedLight,
        }: {
          lightDirection: ReturnType<typeof vec3>;
          lightColor: ReturnType<typeof vec3>;
          reflectedLight: { directDiffuse: ReturnType<typeof vec3> };
        },
        builder: { material: Record<string, unknown> },
      ): void {
        const m = builder.material;
        const lambert = normalView.dot(lightDirection).clamp();
        reflectedLight.directDiffuse.addAssign(
          lightColor
            .mul(lambert)
            .mul(diffuseColor.rgb)
            .mul(m.translucencyNode as ReturnType<typeof float>),
        );
        reflectedLight.directDiffuse.addAssign(
          lightColor.mul(m.sheenTintNode as ReturnType<typeof vec3>),
        );
      }
      override indirect(builder: {
        context: {
          ambientOcclusion: ReturnType<typeof float>;
          irradiance: ReturnType<typeof vec3>;
          reflectedLight: { indirectDiffuse: ReturnType<typeof vec3> };
        };
      }): void {
        const { ambientOcclusion, irradiance, reflectedLight } = builder.context;
        reflectedLight.indirectDiffuse.addAssign(
          irradiance.mul(diffuseColor.rgb).mul(ambientOcclusion),
        );
      }
    }

    const bladeMat = new MeshLambertNodeMaterial() as unknown as Record<string, unknown>;
    const colV = varyingProperty('vec3', 'bladeCol');
    const tV = varyingProperty('float', 'bladeT');
    const flatV = varyingProperty('float', 'bladeFlat');
    bladeMat.positionNode = Fn(() => {
      const p = positionLocal.toVar();
      colV.assign(vec3(0.2, 0.5, 0.1));
      tV.assign(p.y.add(0.5));
      flatV.assign(float(0.25));
      return p;
    })();
    // Deliberately read colV & flatV in colorNode, while bladeT is read ONLY in BladeLightingModel!
    bladeMat.colorNode = colV.mul(float(1.0).sub(flatV.mul(0.2)));
    bladeMat.translucencyNode = mix(float(0.16), float(0.72), tV).mul(
      float(1.0).sub(flatV.mul(0.55)),
    );
    bladeMat.sheenTintNode = colV.mul(tV.mul(0.85).add(0.15));
    bladeMat.setupLightingModel = () => new BladeLightingModel();

    const bladeLedger = new DirectCompatibilityLedger();
    auditDirectMaterialCold(bladeMat, bladeLedger);
    const bladePlan = prepareDirectNodeSurface(bladeMat as never, false, bladeLedger, geo);
    expect(bladePlan).toBeDefined();
    expect(bladeLedger.snapshot().issues).toEqual([]);
    // bladeCol (vec3) + bladeT (f32) pack into a single vec4 varying (_pk_v0) and feed BladeLightingModel.
    expect(bladePlan?.wgsl).toContain('_ev_bladeT = _tsl_vs_out.bladeT;');
    expect(bladePlan?.wgsl).toContain('out._pk_v0 = vec4<f32>(_ev_bladeCol, _ev_bladeT);');
    expect(bladePlan?.wgsl).toContain('forgeax_tsl_lm_direct(in._pk_v0.w,');

    class LeafLightingModel extends PhysicalLightingModel {
      override direct(
        input: {
          lightDirection: ReturnType<typeof vec3>;
          lightColor: ReturnType<typeof vec3>;
          reflectedLight: { directDiffuse: ReturnType<typeof vec3> };
        },
        builder: { material: Record<string, unknown> },
      ): void {
        super.direct(input as never, builder as never);
        input.reflectedLight.directDiffuse.addAssign(
          input.lightColor
            .mul(builder.material.thicknessColorNode as ReturnType<typeof vec3>)
            .mul(builder.material.translucencyNode as ReturnType<typeof float>),
        );
      }
    }
    const leafMat = new MeshSSSNodeMaterial() as unknown as Record<string, unknown>;
    const aParams = attribute('aParams', 'vec4');
    leafMat.colorNode = vec3(0.3, 0.6, 0.2).mul(aParams.y);
    leafMat.translucencyNode = aParams.x;
    leafMat.thicknessColorNode = vec3(0.4, 0.8, 0.2).mul(aParams.z);
    leafMat.setupLightingModel = () => new LeafLightingModel();

    const leafLedger = new DirectCompatibilityLedger();
    auditDirectMaterialCold(leafMat, leafLedger);
    const leafPlan = prepareDirectNodeSurface(leafMat as never, false, leafLedger, geo);
    expect(leafPlan).toBeDefined();
    expect(leafLedger.snapshot().issues).toEqual([]);
    expect(leafPlan?.wgsl).toContain('forgeax_tsl_lm_direct');

    // Anonymous `.toVarying()` nodes shared across main colorNode and custom LightingModel,
    // plus a pure built-in vertex input (`positionGeometry.y.toVarying()`) read ONLY in LightingModel.
    const anonMat = new MeshLambertNodeMaterial() as unknown as Record<string, unknown>;
    const aInst = attribute('aParams', 'vec4');
    const anonColV = mix(vec3(0.15, 0.42, 0.1), vec3(0.32, 0.68, 0.2), aInst.x).toVarying();
    const anonFlatV = aInst.y.mul(0.8).toVarying();
    const anonHeightV = positionGeometry.y.toVarying();
    anonMat.positionNode = positionLocal.add(vec3(0.0, aInst.z.mul(0.2), 0.0));
    anonMat.colorNode = anonColV.mul(float(1.0).sub(anonFlatV.mul(0.15)));
    anonMat.translucencyNode = mix(float(0.18), float(0.75), anonHeightV).mul(
      float(1.0).sub(anonFlatV.mul(0.5)),
    );
    anonMat.sheenTintNode = anonColV.mul(anonHeightV.mul(0.85).add(0.15));
    anonMat.setupLightingModel = () => new BladeLightingModel();

    const anonLedger = new DirectCompatibilityLedger();
    auditDirectMaterialCold(anonMat, anonLedger);
    const anonPlan = prepareDirectNodeSurface(anonMat as never, false, anonLedger, geo);
    expect(anonPlan).toBeDefined();
    expect(anonLedger.snapshot().issues).toEqual([]);
    expect(anonPlan?.wgsl).toContain('forgeax_tsl_lm_direct');
    expect(anonPlan?.wgsl).toContain('out.v_tsl_lm_0 = pos.y;');
  });

  it('lowers clearcoatNode and clearcoatRoughnessNode with zero compat degradation', () => {
    const geo = new BoxGeometry(1, 1, 1);
    const nV = geo.attributes.position.count;
    geo.setAttribute('aCoat', new Float32BufferAttribute(new Float32Array(nV * 4).fill(0.75), 4));

    const mat = new MeshPhysicalNodeMaterial({ clearcoat: 0.5, clearcoatRoughness: 0.15 });
    const aCoat = attribute('aCoat', 'vec4');
    (mat as unknown as Record<string, unknown>).clearcoatNode = aCoat.z;
    (mat as unknown as Record<string, unknown>).clearcoatRoughnessNode = float(0.08);

    const ledger = new DirectCompatibilityLedger();
    auditDirectMaterialCold(mat, ledger);
    const plan = prepareDirectNodeSurface(mat, false, ledger, geo);
    expect(plan).toBeDefined();
    expect(ledger.snapshot().issues).toEqual([]);
    expect(plan?.wgsl).toContain('var clearcoat =');
    expect(plan?.wgsl).toContain('var cc_rough =');
  });
});
