import { KernelShadowCacheController } from '@forgeax/engine-render-kernel';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { MeshStandardNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import {
  ACESFilmicToneMapping,
  AddEquation,
  Color,
  CustomBlending,
  DirectionalLight,
  DoubleSide,
  LinearSRGBColorSpace,
  Mesh,
  MeshBasicMaterial,
  NoToneMapping,
  OneMinusSrcAlphaFactor,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  SRGBColorSpace,
  SrcAlphaFactor,
  ZeroFactor,
} from 'three/src/Three.Core.js';
import { context, float, renderOutput, vec3 } from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import {
  DIRECT_OUTPUT_FLAG_HONOR_MATERIAL_TONE_MAPPED,
  packDirectOutputUniform,
} from '../../../render-kernel/src/pipeline/output-effects';
import { WGSL_KERNEL_4BGL_PBR } from '../../../render-kernel/src/pipeline/shaders';
import { packMaterialParams } from '../../../render-kernel/src/pipeline/standard-renderer-helpers';
import {
  clearPendingShadowUpdates,
  type DirectShadowLightLike,
  evaluateDirectShadowUpdates,
  extractDirectCameraInput,
} from '../direct/direct-camera-env';
import {
  canBlendReduceOpaqueAlpha,
  resolveThreeMaterialBlend,
} from '../direct/direct-material-blend';
import { resolveContextNodeOutput } from '../output-effects';
import { WebGPURenderer } from '../renderer';

describe('renderer.contextNode output extraction and static shadow persistence', () => {
  it('extracts ACESFilmic + SRGB + per-material toneMapped=false contract from standard r187 contextNode', () => {
    const mobileOutputCtx = context({
      getOutput: (
        outputNode: unknown,
        builder: { material?: { toneMapped?: boolean; premultipliedAlpha?: boolean } },
      ) => {
        const tm = builder.material?.toneMapped === false ? NoToneMapping : ACESFilmicToneMapping;
        const node = renderOutput(outputNode as never, tm, SRGBColorSpace);
        node.premultipliedAlpha = builder.material?.premultipliedAlpha === true;
        return node;
      },
    });

    const resolved = resolveContextNodeOutput(mobileOutputCtx, NoToneMapping, LinearSRGBColorSpace);
    expect(resolved).toEqual({
      toneMapping: ACESFilmicToneMapping,
      outputColorSpace: SRGBColorSpace,
      honorMaterialToneMapped: true,
    });

    const canvas = { width: 1280, height: 720, style: {} } as unknown as HTMLCanvasElement;
    const renderer = new WebGPURenderer({
      canvas,
    });
    renderer.toneMapping = NoToneMapping;
    renderer.outputColorSpace = LinearSRGBColorSpace;
    renderer.toneMappingExposure = 0.62;
    renderer.contextNode = mobileOutputCtx as never;

    expect(renderer.currentToneMapping).toBe(ACESFilmicToneMapping);
    expect(renderer.currentColorSpace).toBe(SRGBColorSpace);

    const cam = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
    const scene = new Scene();
    const viewProj = new Float32Array(16);
    const camInput = extractDirectCameraInput(cam, scene, viewProj, {
      clearColor: new Color(0, 0, 0),
      clearAlpha: 1,
      toneMapping: resolved.toneMapping,
      toneMappingExposure: renderer.toneMappingExposure,
      honorMaterialToneMapped: resolved.honorMaterialToneMapped,
      isRenderTarget: false,
    });
    expect(camInput.tonemap).toBe('aces');
    expect(camInput.exposure).toBeCloseTo(0.62, 5);
    expect(camInput.honorMaterialToneMapped).toBe(true);

    // Verify DirectOutput uniform flag bit 8 & material toneMapped=false bit 18 (262144).
    const directUbo = new Float32Array(4);
    packDirectOutputUniform(directUbo, 0, {
      enabled: true,
      tonemapCode: 5,
      encodeSrgb: true,
      honorMaterialToneMapped: true,
    });
    expect(directUbo[0]).toBe(6);
    expect(directUbo[1]).toBe(1);
    expect(Math.round(directUbo[3] ?? 0) & DIRECT_OUTPUT_FLAG_HONOR_MATERIAL_TONE_MAPPED).toBe(
      DIRECT_OUTPUT_FLAG_HONOR_MATERIAL_TONE_MAPPED,
    );

    const matParamsDefault = new Float32Array(80);
    packMaterialParams({ baseColor: [1, 1, 1, 1] }, matParamsDefault);
    expect((Math.round(matParamsDefault[7] ?? 0) & 262144) !== 0).toBe(false);

    const matParamsUntoned = new Float32Array(80);
    packMaterialParams({ baseColor: [1, 1, 1, 1], toneMapped: false }, matParamsUntoned);
    expect((Math.round(matParamsUntoned[7] ?? 0) & 262144) !== 0).toBe(true);
  });

  it('bakes static shadow once on autoUpdate=false + needsUpdate=true and retains it across steady frames', () => {
    const sun = new DirectionalLight(0xfff6ea, 6.2);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.autoUpdate = false;
    sun.shadow.needsUpdate = true;

    const collected = {
      directional: [sun],
      point: [],
      spot: [],
      ambient: [],
      hemisphere: [],
    };
    const pending: DirectShadowLightLike[] = [];
    const shadowCache = new KernelShadowCacheController();
    const vpA = new Float32Array(16);
    vpA[0] = 1;
    vpA[5] = 1;
    vpA[10] = 1;
    vpA[15] = 1;
    const vpB = new Float32Array(vpA);
    vpB[12] = 0.5;
    const emptyChanges = { hasChanges: false, intersectsFrustum: () => false };

    // Frame 1: needsUpdate=true -> renders shadow pass and clears needsUpdate.
    const f1State = evaluateDirectShadowUpdates(collected, true, true, pending);
    expect(f1State).toEqual({ skipShadowRender: false, forceRevisionBump: true });
    const f1Eval = shadowCache.evaluate({
      hasShadowLight: true,
      shadowLightIdx: 0,
      dirCascadeCount: 1,
      slotCount: 1,
      atlasWidth: 2048,
      atlasHeight: 2048,
      atlasValid: true,
      atlasRenderedOnce: false,
      staticAtlasValid: false,
      cascadeVps: [vpA],
      cascadeLayerMasks: [0xffff_ffff],
      externalRev: 1,
      internalRev: 1,
      skipShadowRender: f1State.skipShadowRender,
      allowStaticCache: true,
      staggerCascades: false,
      hasFeatureShadowDraws: false,
      staticCasterCount: 100,
      dynamicCasterCount: 0,
      staticChanges: emptyChanges,
      dynamicChanges: emptyChanges,
      staticBudgetBytes: 16 * 1024 * 1024,
    });
    expect(f1Eval.renderShadowPass).toBe(true);
    clearPendingShadowUpdates(pending);
    expect(sun.shadow.needsUpdate).toBe(false);

    // Frame 2: steady state (autoUpdate=false, needsUpdate=false) -> skips shadow pass, retains baked map.
    const f2State = evaluateDirectShadowUpdates(collected, true, true, pending);
    expect(f2State).toEqual({ skipShadowRender: true, forceRevisionBump: false });
    const f2Eval = shadowCache.evaluate({
      hasShadowLight: true,
      shadowLightIdx: 0,
      dirCascadeCount: 1,
      slotCount: 1,
      atlasWidth: 2048,
      atlasHeight: 2048,
      atlasValid: true,
      atlasRenderedOnce: true,
      staticAtlasValid: false,
      cascadeVps: [vpA],
      cascadeLayerMasks: [0xffff_ffff],
      externalRev: 1,
      internalRev: 1,
      skipShadowRender: f2State.skipShadowRender,
      allowStaticCache: true,
      staggerCascades: false,
      hasFeatureShadowDraws: false,
      staticCasterCount: 100,
      dynamicCasterCount: 0,
      staticChanges: emptyChanges,
      dynamicChanges: emptyChanges,
      staticBudgetBytes: 16 * 1024 * 1024,
    });
    expect(f2Eval.renderShadowPass).toBe(false);

    // Frame 3: sun moves + needsUpdate=true -> re-bakes once.
    sun.shadow.needsUpdate = true;
    const f3State = evaluateDirectShadowUpdates(collected, true, true, pending);
    expect(f3State).toEqual({ skipShadowRender: false, forceRevisionBump: true });
    const f3Eval = shadowCache.evaluate({
      hasShadowLight: true,
      shadowLightIdx: 0,
      dirCascadeCount: 1,
      slotCount: 1,
      atlasWidth: 2048,
      atlasHeight: 2048,
      atlasValid: true,
      atlasRenderedOnce: true,
      staticAtlasValid: false,
      cascadeVps: [vpB],
      cascadeLayerMasks: [0xffff_ffff],
      externalRev: 2,
      internalRev: 1,
      skipShadowRender: f3State.skipShadowRender,
      allowStaticCache: true,
      staggerCascades: false,
      hasFeatureShadowDraws: false,
      staticCasterCount: 100,
      dynamicCasterCount: 0,
      staticChanges: emptyChanges,
      dynamicChanges: emptyChanges,
      staticBudgetBytes: 16 * 1024 * 1024,
    });
    expect(f3Eval.renderShadowPass).toBe(true);
    clearPendingShadowUpdates(pending);
    expect(sun.shadow.needsUpdate).toBe(false);

    // Frame 4: back to steady 0-pass shadow retention.
    const f4State = evaluateDirectShadowUpdates(collected, true, true, pending);
    expect(f4State).toEqual({ skipShadowRender: true, forceRevisionBump: false });
    const f4Eval = shadowCache.evaluate({
      hasShadowLight: true,
      shadowLightIdx: 0,
      dirCascadeCount: 1,
      slotCount: 1,
      atlasWidth: 2048,
      atlasHeight: 2048,
      atlasValid: true,
      atlasRenderedOnce: true,
      staticAtlasValid: false,
      cascadeVps: [vpB],
      cascadeLayerMasks: [0xffff_ffff],
      externalRev: 2,
      internalRev: 1,
      skipShadowRender: f4State.skipShadowRender,
      allowStaticCache: true,
      staggerCascades: false,
      hasFeatureShadowDraws: false,
      staticCasterCount: 100,
      dynamicCasterCount: 0,
      staticChanges: emptyChanges,
      dynamicChanges: emptyChanges,
      staticBudgetBytes: 16 * 1024 * 1024,
    });
    expect(f4Eval.renderShadowPass).toBe(false);
  });

  it('preserves opaque destination alpha for alpha-reducing CustomBlending only on opaque canvases', () => {
    const glassMat = new MeshBasicMaterial({
      transparent: true,
      blending: CustomBlending,
      blendEquation: AddEquation,
      blendSrc: SrcAlphaFactor,
      blendDst: OneMinusSrcAlphaFactor,
      blendEquationAlpha: AddEquation,
      blendSrcAlpha: ZeroFactor,
      blendDstAlpha: OneMinusSrcAlphaFactor,
    });

    const offscreen = resolveThreeMaterialBlend(glassMat, false);
    expect(offscreen.blendState?.color).toEqual({
      srcFactor: 'src-alpha',
      dstFactor: 'one-minus-src-alpha',
      operation: 'add',
    });
    expect(offscreen.blendState?.alpha).toEqual({
      srcFactor: 'zero',
      dstFactor: 'one-minus-src-alpha',
      operation: 'add',
    });
    expect(offscreen.blendState && canBlendReduceOpaqueAlpha(offscreen.blendState)).toBe(true);

    const opaqueCanvas = resolveThreeMaterialBlend(glassMat, true);
    expect(opaqueCanvas.blendState?.color).toEqual(offscreen.blendState?.color);
    expect(opaqueCanvas.blendState?.alpha).toEqual({
      srcFactor: 'zero',
      dstFactor: 'one',
      operation: 'add',
    });
    expect(opaqueCanvas.blendKey).toBe(`${offscreen.blendKey}:opaque-a`);
    expect(opaqueCanvas.blendState && canBlendReduceOpaqueAlpha(opaqueCanvas.blendState)).toBe(
      false,
    );
  });

  it('masks direct-output premultiply bit for straight-alpha transparent draws in WGSL', () => {
    expect(WGSL_KERNEL_4BGL_PBR).toContain(
      'select(direct_flags, direct_flags & ~4u, is_transparent && !is_premul)',
    );
  });

  it('keeps alpha=255 under 1-Pass directOutput when double-layer CustomBlending glass renders on alpha=false canvas', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 64;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      alpha: false,
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;
      renderer.outputColorSpace = LinearSRGBColorSpace;
      renderer.contextNode = context({
        getOutput: (outputNode: unknown) =>
          renderOutput(outputNode as never, ACESFilmicToneMapping, SRGBColorSpace),
      }) as never;

      const scene = new Scene();
      scene.background = new Color(0x203040);
      const cam = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      const glassMat = new MeshStandardNodeMaterial({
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
      });
      (glassMat as unknown as { forceSinglePass: boolean }).forceSinglePass = true;
      glassMat.colorNode = vec3(0.05, 0.12, 0.16);
      glassMat.opacityNode = float(0.8);

      const geo = new PlaneGeometry(1.5, 1.5);
      const front = new Mesh(geo, glassMat);
      front.position.set(0, 0, 0.2);
      const back = new Mesh(geo, glassMat);
      back.position.set(0, 0, -0.2);
      scene.add(back, front);

      const harness = renderer as unknown as {
        readyDirect(): {
          renderAndReadback(
            s: Scene,
            c: OrthographicCamera,
            o: unknown,
          ): Promise<{ readonly pixels: Uint8Array }>;
        };
        buildDirectRenderOptions(h: unknown, s: Scene, c: OrthographicCamera): unknown;
      };
      const host = harness.readyDirect();
      const { pixels: px } = await host.renderAndReadback(
        scene,
        cam,
        harness.buildDirectRenderOptions(host, scene, cam),
      );
      let minA = 255;
      for (let i = 3; i < px.length; i += 4) {
        const a = px[i] ?? 255;
        if (a < minA) minA = a;
      }
      expect(minA).toBe(255);
      geo.dispose();
      glassMat.dispose();
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });
});
