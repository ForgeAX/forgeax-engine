import { describe, expect, it } from 'vitest';
import {
  type BufferId,
  compileKernelRenderPipeline,
  createKernelStandardPipeline,
  createProjectedDecalKernelFeature,
  type KernelAssetApi,
  type KernelGraphTextureHandle,
  type KernelRenderFeature,
  type KernelStandardGraphTopology,
  type KernelStandardPipelineFrame,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '../index.js';
import { addForwardDepthPrepass } from '../pipeline/standard-graph-passes.js';
import { buildStandardTopologyKey } from '../pipeline/standard-renderer-helpers.js';

function baseTopology(
  overrides: Partial<KernelStandardGraphTopology> = {},
): KernelStandardGraphTopology {
  return {
    hdrFormat: 'rgba16float',
    outputFormat: 'rgba8unorm',
    headless: true,
    supportsScene4Bgl: true,
    hasShadowLight: false,
    shadowAtlasDim: 0,
    hasSkybox: false,
    hasTransparent: false,
    bloomEnabled: false,
    fxaaEnabled: false,
    hasDebugLines: false,
    hasUiOverlay: false,
    hasReadback: false,
    ...overrides,
  };
}

function makeColorReplaceFeature(
  name: string,
  stage: KernelRenderFeature<KernelStandardPipelineFrame>['stage'],
  passName: string,
  extra?: Partial<KernelRenderFeature<KernelStandardPipelineFrame>>,
): KernelRenderFeature<KernelStandardPipelineFrame> {
  return {
    name,
    stage,
    ...extra,
    install(builder, targets) {
      const src = targets.currentColor ?? targets.sceneColor;
      const outRes = builder.createTexture(`${passName}.out`, { format: src.format });
      if (!outRes.ok) return outRes;
      const pRes = builder.addRasterPass(passName, {
        reads: [src],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        encode() {},
      });
      if (!pRes.ok) return pRes;
      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };
}

describe('3-pipeline alignment contracts (Forward WebGPU / Deferred WebGPU / WebGL2 Forward)', () => {
  it('enforces Deferred MSAA exclusion in topology key and pipeline compilation', () => {
    const base = {
      hdrFormat: 'rgba16float' as GPUTextureFormat,
      outputFormat: 'rgba8unorm' as GPUTextureFormat,
      headless: true,
      supportsScene4Bgl: true,
      hasShadowLight: false,
      shadowAtlasDim: 0,
      shadowAtlasHeight: 0,
      primaryShadowTileDim: 0,
      hasTransparent: false,
      hasDebugLines: false,
      hasUiOverlay: false,
      directTargetOutput: false,
      outputColorFormats: ['rgba8unorm' as GPUTextureFormat],
      hasExternalOutputTarget: false,
      hasExternalDepthTarget: false,
      hasBackgroundTexture: false,
      hasStencil: false,
      supportsDepth32FloatStencil8: true,
      hasTransmission: false,
      hasContactShadow: false,
      hasOpaqueDepthSnapshot: false,
      hasOpaqueColorSnapshot: false,
    };
    const identityMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const frameInput = {
      width: 128,
      height: 128,
      camera: {
        view: identityMat,
        proj: identityMat,
        viewProj: identityMat,
        position: [0, 0, 5] as const,
        sampleCount: 4 as const,
      },
      lights: [],
    };

    const fwd = buildStandardTopologyKey({ ...frameInput, deferredPath: false }, base, []);
    expect(fwd.topology.deferredPath).toBe(false);
    expect(fwd.topology.sampleCount).toBe(4);

    const def = buildStandardTopologyKey({ ...frameInput, deferredPath: true }, base, []);
    expect(def.topology.deferredPath).toBe(true);
    expect(def.topology.sampleCount).toBe(1);

    const rejected = compileKernelRenderPipeline(
      createKernelStandardPipeline(baseTopology({ deferredPath: true, sampleCount: 4 })),
      [],
      { surfaceSize: { width: 128, height: 128 } },
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.code).toBe('kernel-capability-unsupported');
    }
  });

  it('orders after-transparent and before-post features canonically regardless of registration order', () => {
    const order: string[] = [];
    const recordFeature = (
      name: string,
      stage: KernelRenderFeature<KernelStandardPipelineFrame>['stage'],
      passName: string,
      before?: readonly string[],
      after?: readonly string[],
    ): KernelRenderFeature<KernelStandardPipelineFrame> => ({
      name,
      stage,
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
      install(builder, targets) {
        order.push(name);
        const src = targets.currentColor ?? targets.sceneColor;
        const outRes = builder.createTexture(`${passName}.out`, { format: src.format });
        if (!outRes.ok) return outRes;
        const pRes = builder.addRasterPass(passName, {
          reads: [src],
          colorAttachments: [
            { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          encode() {},
        });
        if (!pRes.ok) return pRes;
        targets.setCurrentColor?.(outRes.value);
        return ok(undefined);
      },
    });

    // Register in completely reversed order matching the real feature contracts:
    // OIT -> VFX -> WaterAdvanced -> VolFog -> DoF -> LightShafts.
    const features: KernelRenderFeature<KernelStandardPipelineFrame>[] = [
      recordFeature('standard-light-shafts', 'after-transparent', 'pass-light-shafts', undefined, [
        'kernel.oit',
        'kernel.vfx',
        'kernel.water-advanced',
        'kernel.volumetric-fog',
        'kernel.depth-of-field',
      ]),
      recordFeature(
        'kernel.depth-of-field',
        'after-transparent',
        'pass-dof',
        ['standard-light-shafts'],
        ['kernel.oit', 'kernel.vfx', 'kernel.water-advanced', 'kernel.volumetric-fog'],
      ),
      recordFeature(
        'kernel.volumetric-fog',
        'after-transparent',
        'pass-volfog',
        ['kernel.depth-of-field', 'standard-light-shafts'],
        ['kernel.oit', 'kernel.vfx', 'kernel.water-advanced'],
      ),
      recordFeature(
        'kernel.water-advanced',
        'after-transparent',
        'pass-water-adv',
        ['kernel.volumetric-fog', 'kernel.depth-of-field', 'standard-light-shafts'],
        ['kernel.oit', 'kernel.vfx'],
      ),
      recordFeature(
        'kernel.vfx',
        'after-transparent',
        'pass-vfx',
        [
          'kernel.water-advanced',
          'kernel.volumetric-fog',
          'kernel.depth-of-field',
          'standard-light-shafts',
        ],
        ['kernel.oit'],
      ),
      recordFeature('kernel.oit', 'after-transparent', 'pass-oit', [
        'kernel.vfx',
        'kernel.water-advanced',
        'kernel.volumetric-fog',
        'kernel.depth-of-field',
        'standard-light-shafts',
      ]),
      // before-post in reverse order
      recordFeature('kernel.outline', 'before-post', 'pass-dist-outline', undefined, [
        'kernel.tsr',
        'kernel.auto-exposure',
      ]),
      recordFeature(
        'kernel.auto-exposure',
        'before-post',
        'pass-ae',
        ['kernel.outline'],
        ['kernel.tsr', 'kernel.auto-exposure.half'],
      ),
      recordFeature(
        'kernel.auto-exposure.half',
        'before-post',
        'pass-ae-half',
        ['kernel.auto-exposure', 'kernel.outline'],
        ['kernel.tsr'],
      ),
      recordFeature('kernel.tsr', 'before-post', 'pass-tsr', [
        'kernel.auto-exposure.half',
        'kernel.auto-exposure',
        'kernel.outline',
      ]),
    ];

    const compiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(baseTopology({ hasMotionBlur: true })),
      features,
      { surfaceSize: { width: 128, height: 128 } },
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const passNames = compiled.value.inspect().passes.map((p) => p.name);
    const idx = (n: string) => passNames.indexOf(n);

    // after-transparent: OIT -> VFX -> WaterAdvanced -> VolFog -> DoF -> LightShafts
    expect(idx('pass-oit')).toBeLessThan(idx('pass-vfx'));
    expect(idx('pass-vfx')).toBeLessThan(idx('pass-water-adv'));
    expect(idx('pass-water-adv')).toBeLessThan(idx('pass-volfog'));
    expect(idx('pass-volfog')).toBeLessThan(idx('pass-dof'));
    expect(idx('pass-dof')).toBeLessThan(idx('pass-light-shafts'));

    // before-post: TSR -> MotionBlur -> AutoExposure.half -> AutoExposure -> DistanceOutline
    expect(idx('pass-light-shafts')).toBeLessThan(idx('pass-tsr'));
    expect(idx('pass-tsr')).toBeLessThan(idx('standard-motion-blur'));
    expect(idx('standard-motion-blur')).toBeLessThan(idx('pass-ae-half'));
    expect(idx('pass-ae-half')).toBeLessThan(idx('pass-ae'));
    expect(idx('pass-ae')).toBeLessThan(idx('pass-dist-outline'));

    // Detect contradictory cycles cleanly.
    const cyclic = compileKernelRenderPipeline(
      createKernelStandardPipeline(baseTopology()),
      [
        recordFeature('a', 'after-opaque', 'pa', ['b'], ['b']),
        recordFeature('b', 'after-opaque', 'pb'),
      ],
      { surfaceSize: { width: 64, height: 64 } },
    );
    expect(cyclic.ok).toBe(false);
    if (!cyclic.ok) {
      expect(cyclic.error.code).toBe('kernel-pass-resource-conflict');
    }
  });

  it('runs pre-opaque colorless MSAA depth resolve, retires msaa-color-sync and forward mrtGBuffer, and auto-discards MSAA color on final writer', () => {
    let seenResolvedDepth: KernelGraphTextureHandle | undefined;
    const decalStub: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'kernel.projected-decals',
      stage: 'after-opaque',
      install(builder, targets) {
        seenResolvedDepth = targets.resolvedDepth ?? targets.extras?.resolvedDepth;
        const src = targets.currentColor ?? targets.sceneColor;
        const outRes = builder.createTexture('decal-out', { format: src.format });
        if (!outRes.ok) return outRes;
        const p = builder.addRasterPass('decal-apply', {
          reads: seenResolvedDepth !== undefined ? [src, seenResolvedDepth] : [src],
          colorAttachments: [
            { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          encode() {},
        });
        if (!p.ok) return p;
        targets.setCurrentColor?.(outRes.value);
        return ok(undefined);
      },
    };

    const compiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        baseTopology({
          sampleCount: 4,
          hasTransparent: true,
          hasSingleLayerMedium: true,
        }),
      ),
      [decalStub],
      { surfaceSize: { width: 128, height: 128 } },
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const info = compiled.value.inspect();
    const passNames = info.passes.map((p) => p.name);
    const texNames = info.resources.map((r) => r.name);

    // Pre-opaque colorless MSAA depth resolve immediately follows unified prepass and precedes opaque & decal-apply.
    expect(seenResolvedDepth).toBeDefined();
    expect(seenResolvedDepth?.name).toBe('forward-screen-depth-resolve-depth');
    expect(passNames).toContain('standard-scene-surface-data');
    expect(passNames).toContain('forward-screen-depth-resolve');
    expect(passNames.indexOf('standard-scene-surface-data')).toBeLessThan(
      passNames.indexOf('forward-screen-depth-resolve'),
    );
    expect(passNames.indexOf('forward-screen-depth-resolve')).toBeLessThan(
      passNames.indexOf('standard-forward-opaque'),
    );
    expect(passNames.indexOf('forward-screen-depth-resolve')).toBeLessThan(
      passNames.indexOf('decal-apply'),
    );
    const resolvePass = info.passes.find((p) => p.name === 'forward-screen-depth-resolve');
    expect(resolvePass?.colorAttachments).toEqual([]);
    expect(resolvePass?.depthAttachment?.target).toBe('forward-screen-depth-resolve-depth');

    // When single-layer medium samples `standard-hdr-msaa`, MSAA samples are not private so storeOp stays 'store';
    // without a sampled MSAA reader, final MSAA writer resolves once and auto-discards MSAA samples (no standard-msaa-color-sync).
    const transparentPass = info.passes.find((p) => p.name === 'standard-forward-transparent');
    expect(transparentPass?.colorAttachments?.[0]?.resolveTarget).toBe('standard-hdr-color');
    expect(transparentPass?.colorAttachments?.[0]?.storeOp).toBe('store');

    const plainMsaa = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        baseTopology({
          sampleCount: 4,
          hasSkybox: true,
          hasTransparent: true,
        }),
      ),
      [],
      { surfaceSize: { width: 128, height: 128 } },
    ).unwrap();
    const plainInfo = plainMsaa.inspect();
    const plainTransparent = plainInfo.passes.find(
      (p) => p.name === 'standard-forward-transparent',
    );
    expect(plainTransparent?.colorAttachments?.[0]?.resolveTarget).toBe('standard-hdr-color');
    expect(plainTransparent?.colorAttachments?.[0]?.storeOp).toBe('discard');
    expect(plainInfo.rasterBatches.map((b) => b.name)).toContain(
      'standard-skybox + standard-forward-opaque + standard-forward-transparent',
    );

    // Retired legacy passes and forward GBuffer resources are absent.
    expect(passNames).not.toContain('standard-depth-resolve');
    expect(passNames).not.toContain('decal-depth-resolve');
    expect(passNames).not.toContain('standard-msaa-color-sync');
    expect(passNames).not.toContain('standard-gbuffer');
    expect(passNames).not.toContain('single-layer-medium-nearest-resolve');
    expect(texNames).not.toContain('standard-gbuf-receiver-context');
    expect(texNames).not.toContain('standard-gbuf-normal');
    expect(texNames).not.toContain('standard-scene-surface-normal');
  });

  it('runs Deferred projected decals before AO & Deferred Lighting and skips redundant velocity pass', () => {
    let seenDeferredTemporal: KernelGraphTextureHandle | undefined;
    let seenDeferredVelocity: KernelGraphTextureHandle | undefined;
    let velocityPassEmitted = false;

    const velocityProbe: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'kernel.scene-velocity',
      stage: 'before-opaque',
      install(builder, targets) {
        seenDeferredTemporal = targets.extras?.deferredGbufTemporal;
        seenDeferredVelocity = targets.extras?.deferredGbufVelocity;
        if (seenDeferredVelocity !== undefined) return ok(undefined);
        velocityPassEmitted = true;
        return builder.addRasterPass('standard-depth-velocity', {
          colorAttachments: [],
          encode() {},
        });
      },
    };
    const decalDeferredStub: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'kernel.projected-decals',
      stage: 'after-opaque',
      install(builder, targets) {
        const gNormal = targets.extras?.deferredGbufNormalPacked;
        expect(gNormal).toBeDefined();
        expect(gNormal?.format).toBe('rg32uint');
        const outRes = builder.createTexture('decal-gbuf-normal-packed', {
          format: gNormal?.format ?? 'rg32uint',
        });
        if (!outRes.ok) return outRes;
        const p = builder.addRasterPass('decal-apply', {
          reads: gNormal !== undefined ? [gNormal] : [],
          colorAttachments: [
            { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          ],
          encode() {},
        });
        if (!p.ok) return p;
        targets.setExtra?.('deferredGbufNormalPacked', outRes.value);
        return ok(undefined);
      },
    };

    const stubProg = 1 as never;
    const compiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        baseTopology({
          deferredPath: true,
          deferredAo: true,
          deferredVisibleSurface: true,
          surfaceWidth: 128,
          surfaceHeight: 128,
        }),
        {
          depthPyramidShaders: {
            seedFurthestCompute: stubProg,
            seedFurthestMsaaCompute: stubProg,
            reduceFurthestCompute: stubProg,
            seedFurthestFragment: stubProg,
            seedFurthestPaddedFragment: stubProg,
            reduceFurthestFragment: stubProg,
          },
          hdrpAoShaders: {
            screenSsaoFullNormal: stubProg,
            screenSsaoSetup: stubProg,
            screenSsaoSetupCoarse: stubProg,
            screenSsaoCoarse: stubProg,
            screenSsaoCoarseUpsample: stubProg,
            screenSsaoFullNormalUpsample: stubProg,
            screenGtaoNormalRaster: stubProg,
            screenGtaoNormalCompute: stubProg,
            screenGtaoSpatial: stubProg,
            screenGtaoTemporal: stubProg,
            screenGtaoTemporalSceneData: stubProg,
            screenGtaoResolve: stubProg,
            forwardDepthCalc: stubProg,
            forwardDepthCalcMsaa: stubProg,
            forwardDepthBlur: stubProg,
            forwardDepthBlurMsaa: stubProg,
            forwardModulate: stubProg,
            kernelBytes: new Uint8Array(64 * 16),
            noiseTexture: 1 as never,
            noiseSampler: 1 as never,
          },
        },
      ),
      [velocityProbe, decalDeferredStub],
      { surfaceSize: { width: 128, height: 128 } },
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const passNames = compiled.value.inspect().passes.map((p) => p.name);
    expect(passNames.indexOf('standard-gbuffer')).toBeLessThan(passNames.indexOf('decal-apply'));
    expect(passNames.indexOf('decal-apply')).toBeLessThan(passNames.indexOf('ssao-calc'));
    expect(passNames.indexOf('ssao-calc')).toBeLessThan(
      passNames.indexOf('standard-deferred-lighting'),
    );
    expect(seenDeferredTemporal).toBeDefined();
    expect(seenDeferredVelocity).toBeDefined();
    expect(velocityPassEmitted).toBe(false);
    expect(passNames).not.toContain('standard-depth-velocity');

    // Compact Deferred (`standard-gbuffer/4`) emits r32uint `gbuffer-a` and matching r32uint decal target.
    let nextAssetId = 1;
    const mockAssets = new Proxy(
      {},
      {
        get: (_target, prop) => {
          if (prop === 'registerShaderProgram') return () => ok(nextAssetId++ as ShaderProgramId);
          if (prop === 'createTexture') return () => ok(nextAssetId++ as TextureId);
          if (prop === 'createSampler') return () => ok(nextAssetId++ as SamplerId);
          if (prop === 'createBuffer') return () => ok(nextAssetId++ as BufferId);
          return () => ok(undefined);
        },
      },
    ) as unknown as KernelAssetApi;
    const compactDecal = createProjectedDecalKernelFeature(mockAssets, { enabled: true }).unwrap();
    try {
      const compactCompiled = compileKernelRenderPipeline(
        createKernelStandardPipeline(
          baseTopology({
            deferredPath: true,
            compactGbuffer: true,
            deferredAo: true,
            surfaceWidth: 128,
            surfaceHeight: 128,
          }),
          {
            depthPyramidShaders: {
              seedFurthestCompute: stubProg,
              seedFurthestMsaaCompute: stubProg,
              reduceFurthestCompute: stubProg,
              seedFurthestFragment: stubProg,
              seedFurthestPaddedFragment: stubProg,
              reduceFurthestFragment: stubProg,
            },
            hdrpAoShaders: {
              screenSsaoFullNormal: stubProg,
              screenSsaoSetup: stubProg,
              screenSsaoSetupCoarse: stubProg,
              screenSsaoCoarse: stubProg,
              screenSsaoCoarseUpsample: stubProg,
              screenSsaoFullNormalUpsample: stubProg,
              screenGtaoNormalRaster: stubProg,
              screenGtaoNormalCompute: stubProg,
              screenGtaoSpatial: stubProg,
              screenGtaoTemporal: stubProg,
              screenGtaoTemporalSceneData: stubProg,
              screenGtaoResolve: stubProg,
              forwardDepthCalc: stubProg,
              forwardDepthCalcMsaa: stubProg,
              forwardDepthBlur: stubProg,
              forwardDepthBlurMsaa: stubProg,
              forwardModulate: stubProg,
              kernelBytes: new Uint8Array(64 * 16),
              noiseTexture: 1 as never,
              noiseSampler: 1 as never,
            },
          },
        ),
        [compactDecal.feature],
        { surfaceSize: { width: 128, height: 128 } },
      );
      expect(compactCompiled.ok).toBe(true);
      if (!compactCompiled.ok) return;
      const compactInfo = compactCompiled.value.inspect();
      expect(compactInfo.resources.find((r) => r.name === 'gbuffer-a')?.format).toBe('r32uint');
      expect(compactInfo.resources.find((r) => r.name === 'decal-gbuf-normal-packed')?.format).toBe(
        'r32uint',
      );
      const compactPassNames = compactInfo.passes.map((p) => p.name);
      expect(compactPassNames.indexOf('standard-gbuffer')).toBeLessThan(
        compactPassNames.indexOf('decal-apply'),
      );
      expect(compactPassNames.indexOf('decal-apply')).toBeLessThan(
        compactPassNames.indexOf('ssao-calc'),
      );
      expect(compactPassNames.indexOf('ssao-calc')).toBeLessThan(
        compactPassNames.indexOf('standard-deferred-lighting'),
      );
    } finally {
      compactDecal.dispose();
    }
  });

  it('provides pre-tonemap HDR edge source to SMAA, runs post/after-tonemap hooks on all branches, and places non-distance outline and debug lines post-tonemap', () => {
    let smaaEdgeSrcId: number | undefined;
    let smaaBlendSrcId: number | undefined;
    const smaaStub: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'kernel.smaa',
      stage: 'after-tonemap',
      install(builder, targets) {
        const src = targets.currentColor ?? targets.sceneColor;
        const edgeSrc = targets.extras?.['smaa-edge-source'] ?? src;
        smaaEdgeSrcId = edgeSrc.id;
        smaaBlendSrcId = src.id;
        const dst = targets.extras?.['smaa-direct-output'];
        const out = dst ?? targets.outputTarget;
        const p = builder.addRasterPass('kernel.smaa.blend-pass', {
          reads: [edgeSrc, src],
          colorAttachments: [
            { target: out, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          encode() {},
        });
        if (!p.ok) return p;
        targets.setCurrentColor?.(out);
        return ok(undefined);
      },
    };
    const editorStub = makeColorReplaceFeature(
      'kernel.editor-assistance',
      'after-tonemap',
      'editor-assistance',
    );
    const linearOutlineStub = makeColorReplaceFeature(
      'kernel.outline',
      'post',
      'outline-composite',
    );

    // Branch 1: directSmaa + editor-assistance + debug lines
    const directSmaaCompiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(baseTopology({ hasDebugLines: true })),
      [smaaStub, editorStub],
      { surfaceSize: { width: 128, height: 128 } },
    );
    expect(directSmaaCompiled.ok).toBe(true);
    if (!directSmaaCompiled.ok) return;
    const smaaPasses = directSmaaCompiled.value.inspect().passes.map((p) => p.name);
    expect(smaaEdgeSrcId).not.toBe(smaaBlendSrcId);
    expect(smaaPasses).toContain('standard-grade');
    expect(smaaPasses).toContain('editor-assistance');
    expect(smaaPasses.indexOf('standard-grade')).toBeGreaterThanOrEqual(0);
    expect(smaaPasses.indexOf('kernel.smaa.blend-pass')).toBeLessThan(
      smaaPasses.indexOf('editor-assistance'),
    );
    expect(smaaPasses.indexOf('standard-grade')).toBeLessThan(
      smaaPasses.indexOf('standard-debug-lines'),
    );

    // Branch 2: standard-output-v2 linear-LDR seam (outline + editor-assistance + debug lines + barrel distortion -> standard-encode)
    const lensCompiled = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        baseTopology({ hasBarrelDistortion: true, hasDebugLines: true }),
      ),
      [linearOutlineStub, smaaStub, editorStub],
      { surfaceSize: { width: 128, height: 128 } },
    );
    expect(lensCompiled.ok).toBe(true);
    if (!lensCompiled.ok) return;
    const lensPasses = lensCompiled.value.inspect().passes.map((p) => p.name);
    expect(lensPasses.indexOf('standard-grade')).toBeGreaterThanOrEqual(0);
    expect(lensPasses.indexOf('standard-grade')).toBeLessThan(
      lensPasses.indexOf('outline-composite'),
    );
    expect(lensPasses.indexOf('outline-composite')).toBeLessThan(
      lensPasses.indexOf('standard-debug-lines'),
    );
    expect(lensPasses.indexOf('standard-debug-lines')).toBeLessThan(
      lensPasses.indexOf('barrel-distortion'),
    );
    expect(lensPasses).toContain('editor-assistance');
    expect(lensPasses.indexOf('standard-grade')).toBeLessThan(
      lensPasses.indexOf('editor-assistance'),
    );
    expect(lensPasses.indexOf('editor-assistance')).toBeLessThan(
      lensPasses.indexOf('standard-encode'),
    );
  });

  it('runs unified forward prepass when stencil is active on depth32float-stencil8, skips only when forwardPrepass is false, and routes skinned custom-shadow queues without stride mismatch', () => {
    const withStencil = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        baseTopology({ hasStencil: true, supportsDepth32FloatStencil8: true }),
      ),
      [],
      { surfaceSize: { width: 128, height: 128 } },
    );
    expect(withStencil.ok).toBe(true);
    if (!withStencil.ok) return;
    const stencilInfo = withStencil.value.inspect();
    const stencilPasses = stencilInfo.passes.map((p) => p.name);
    expect(stencilPasses).toContain('standard-scene-surface-data');
    expect(stencilPasses).not.toContain('standard-forward-depth-prepass');
    expect(stencilInfo.resources.find((r) => r.name === 'standard-scene-depth')?.format).toBe(
      'depth32float-stencil8',
    );
    const stencilPrepass = stencilInfo.passes.find((p) => p.name === 'standard-scene-surface-data');
    expect(stencilPrepass?.colorAttachments).toEqual([]);
    expect(stencilPrepass?.depthAttachment).toMatchObject({
      target: 'standard-scene-depth',
      loadOp: 'clear',
      storeOp: 'store',
      stencilLoadOp: 'clear',
      stencilStoreOp: 'store',
    });
    const stencilOpaque = stencilInfo.passes.find((p) => p.name === 'standard-forward-opaque');
    expect(stencilOpaque?.depthAttachment).toMatchObject({
      target: 'standard-scene-depth',
      loadOp: 'load',
      storeOp: 'store',
      stencilLoadOp: 'load',
      stencilStoreOp: 'store',
    });

    const noStencil = compileKernelRenderPipeline(
      createKernelStandardPipeline(baseTopology({ hasStencil: false })),
      [],
      { surfaceSize: { width: 128, height: 128 } },
    );
    expect(noStencil.ok).toBe(true);
    if (!noStencil.ok) return;
    expect(noStencil.value.inspect().passes.map((p) => p.name)).toContain(
      'standard-scene-surface-data',
    );

    const disabledPrepass = compileKernelRenderPipeline(
      createKernelStandardPipeline(baseTopology({ forwardPrepass: false })),
      [],
      { surfaceSize: { width: 128, height: 128 } },
    );
    expect(disabledPrepass.ok).toBe(true);
    if (!disabledPrepass.ok) return;
    const disabledInfo = disabledPrepass.value.inspect();
    const disabledPasses = disabledInfo.passes.map((p) => p.name);
    expect(disabledPasses).not.toContain('standard-scene-surface-data');
    expect(disabledPasses).not.toContain('standard-depth-prepass');
    expect(disabledPasses).not.toContain('standard-forward-depth-prepass');
    expect(
      disabledInfo.passes.find((p) => p.name === 'standard-forward-opaque')?.depthAttachment
        ?.loadOp,
    ).toBe('clear');

    // Verify addForwardDepthPrepass never binds non-skinned depthPrepassMasked to skinned
    // custom-shadow queues (2451..2490) and splits the skinned range around custom depth prepasses.
    let capturedEncode:
      | ((
          pass: {
            setViewport: (...args: unknown[]) => void;
            setScissor: (...args: unknown[]) => void;
            drawRenderers: (desc: {
              queueMin: number;
              queueMax: number;
              overrideShader?: ShaderProgramId;
            }) => void;
          },
          frame: KernelStandardPipelineFrame,
        ) => void)
      | undefined;
    const mockBuilder = {
      addRasterPass(_name: string, desc: { encode: NonNullable<typeof capturedEncode> }) {
        capturedEncode = desc.encode;
        return ok(undefined);
      },
    };
    const addRes = addForwardDepthPrepass(
      mockBuilder as unknown as Parameters<typeof addForwardDepthPrepass>[0],
      { id: 1 } as unknown as KernelGraphTextureHandle,
      false,
      true,
    );
    expect(addRes.ok).toBe(true);
    expect(capturedEncode).toBeDefined();

    const runWithCustomQueues = (
      customShadowQueues: KernelStandardPipelineFrame['customShadowQueues'],
    ) => {
      const draws: { queueMin: number; queueMax: number; overrideShader?: ShaderProgramId }[] = [];
      const mockPass = {
        setViewport() {},
        setScissor() {},
        drawRenderers(desc: {
          queueMin: number;
          queueMax: number;
          overrideShader?: ShaderProgramId;
        }) {
          draws.push(desc);
        },
      };
      const mockFrame = {
        supportsScene4Bgl: true,
        skipScene4BglDraw: false,
        camera: { cullMask: 0xffff_ffff },
        hasMaterialClipping: false,
        mainCullId: 0,
        viewUniformOffset: 0,
        viewUniformLength: 256,
        skinnedObjectCount: 1,
        customShadowQueues,
        shaders: {
          depthPositionOnly: 10 as ShaderProgramId,
          depthPrepass: 11 as ShaderProgramId,
          depthPrepassMasked: 12 as ShaderProgramId,
          depthPrepassSkinned: 13 as ShaderProgramId,
          depthPrepassMaskedSkinned: 14 as ShaderProgramId,
        },
      } as unknown as KernelStandardPipelineFrame;
      capturedEncode?.(mockPass, mockFrame);
      return draws;
    };

    // Case 1: skinned custom-shadow queue 2471 without custom depth prepass (e.g. shadowSide flip).
    const drawsNoCustomPrepass = runWithCustomQueues([
      { queue: 2471, shaderId: 99 as ShaderProgramId },
    ]);
    expect(
      drawsNoCustomPrepass.some(
        (d) => d.queueMin === 2471 && d.queueMax === 2471 && d.overrideShader === 12,
      ),
    ).toBe(false);
    expect(drawsNoCustomPrepass.filter((d) => d.overrideShader === 13)).toEqual([
      expect.objectContaining({ queueMin: 2451, queueMax: 2488, overrideShader: 13 }),
    ]);
    expect(drawsNoCustomPrepass.filter((d) => d.overrideShader === 14)).toEqual([
      expect.objectContaining({ queueMin: 2489, queueMax: 2490, overrideShader: 14 }),
    ]);

    // Case 2: skinned custom-shadow queue 2471 WITH custom skinned depth prepass shader 77.
    const drawsWithCustomPrepass = runWithCustomQueues([
      { queue: 2471, shaderId: 99 as ShaderProgramId, depthPrepassShaderId: 77 as ShaderProgramId },
    ]);
    expect(drawsWithCustomPrepass.filter((d) => d.overrideShader === 77)).toEqual([
      expect.objectContaining({ queueMin: 2471, queueMax: 2471, overrideShader: 77 }),
    ]);
    expect(drawsWithCustomPrepass.filter((d) => d.overrideShader === 13)).toEqual([
      expect.objectContaining({ queueMin: 2451, queueMax: 2470, overrideShader: 13 }),
      expect.objectContaining({ queueMin: 2472, queueMax: 2488, overrideShader: 13 }),
    ]);
  });
});
