import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { halfFloat, quat } from '@forgeax/engine-math';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  type RecorderAttachment,
  summarizePasses,
  traceSinglePixelOnGrid,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  createTemporalUpscalerKernelFeature,
  TEMPORAL_UPSCALER_SEPARATE_OPAQUE_COLOR_EXTRA_KEY,
  TEMPORAL_UPSCALER_SEPARATE_TRANSLUCENCY_EXTRA_KEY,
} from '@forgeax/engine-shader/feature-temporal-upscaler';
import {
  buildBridgeVelocityEntityExtra,
  TEMPORAL_UPSCALER_MATERIAL_CLASS_EXTRA_KEY,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '@forgeax/engine-shader/kernel-frame';
import { ok } from '@forgeax/engine-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { Camera, perspective, TONEMAP_NONE } from '../components/camera';
import { DirectionalLight, MeshFilter, MeshRenderer } from '../components/index';
import { Materials } from '../index';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';
import {
  captureHostGrid,
  createShaderAwareRegistry,
} from './temporal-upscaler-occlusion-reprojection.fixture';
import {
  CUSTOM_ANIMATED_FOLIAGE_WGSL,
  installTestOnlyThinFaultShaderPatch,
  runHostThinMaterialScenario,
  runLocalGlassEnterOccludeExitTrajectory,
  runMatchedPhaseWorkgroupSeamExperiment,
  runMeasureLerpClampLab,
  runSubpixelLineZeroCoverageKeepClassComparison,
  runWeightRelaxationLab,
  UNCLASSIFIED_FINISH_SURFACE_WGSL,
} from './temporal-upscaler-thin-geometry-coverage.fixture';
import type { RhiDevice } from './test-rhi-types.fixture';

function mustVal<T>(v: T | undefined | null, label = 'value'): T {
  if (v === undefined || v === null) throw new Error(`Expected ${label}`);
  return v;
}

function requireRecorder(rec: RecorderAttachment | null): RecorderAttachment {
  if (!rec) throw new Error('RecorderAttachment not initialized');
  return rec;
}

describe('Stage 23.5: Thin-geometry coverage evidence, detection, translucency relaxation & LerpClamp3x3', () => {
  let rhiDevice: RhiDevice;

  beforeAll(async () => {
    const adapter = (await webgpu.rhi.requestAdapter()).unwrap();
    rhiDevice = (await adapter.requestDevice()).unwrap();
  });

  afterAll(() => {
    if (rhiDevice) webgpu.disposeDevice(rhiDevice);
  });

  it('Part 0: enforces zero dedicated passes/textures when disabled, reports raster fallback explicitly, and reports missing material input without luminance guessing', {
    timeout: 240_000,
  }, async () => {
    // 1. Default / thinGeometryDetection=false produces zero thin-geometry passes and zero persistent coverage bytes:
    const offRes = await runHostThinMaterialScenario({
      kind: 'two-sided-foliage',
      thinGeometryDetection: false,
    });
    expect(offRes.inspect.requested).toBe(false);
    expect(offRes.inspect.active).toBe(false);
    expect(offRes.inspect.disableReason).toBe('disabled-by-config');
    expect(offRes.inspect.coverageInputStatus).toBe('inactive');
    expect(offRes.inspect.persistentCoverageBytes).toBe(0);
    expect(offRes.borderRelaxWeight).toBe(0);
    expect(offRes.passLabels.some((l) => l.includes('standard-material-class'))).toBe(false);
    expect(offRes.passLabels.some((l) => l.includes('temporal-upscaler-measure-coverage'))).toBe(
      false,
    );
    expect(
      offRes.passLabels.some((l) => l.includes('temporal-upscaler-detect-thin-geometry')),
    ).toBe(false);
    expect(offRes.passLabels.some((l) => l.includes('temporal-upscaler-weight-relaxation'))).toBe(
      false,
    );

    // 2. Raster / non-compute platform auto-disables thinGeometryDetection with observable disableReason:
    let nextId = 1;
    const mockAssets = new Proxy(
      {},
      {
        get: () => () => ({ ok: true, value: nextId++ }),
      },
    ) as unknown as Parameters<typeof createTemporalUpscalerKernelFeature>[0];
    const rasterTemporalUpscaler = createTemporalUpscalerKernelFeature(mockAssets, {
      supportsCompute: false,
      rgba16floatRenderable: true,
      maxColorAttachments: 8,
      maxColorAttachmentBytesPerSample: 64,
      thinGeometryDetection: true,
    }).unwrap();
    expect(rasterTemporalUpscaler.getThinGeometryDetection()).toBe(false);
    expect(rasterTemporalUpscaler.inspectThinGeometry()).toMatchObject({
      requested: true,
      active: false,
      disableReason: 'disabled-raster-fallback',
      coverageInputStatus: 'inactive',
      persistentCoverageBytes: 0,
    });
    rasterTemporalUpscaler.dispose();

    // 3. Dynamic toggle true -> false allocates and then releases persistent coverage history cleanly:
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    try {
      const temporalUpscaler = host
        .enableTemporalUpscaler({ renderScale: 1.0, thinGeometryDetection: true })
        .unwrap();
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.5, 0.5, 0.5, 1])).unwrap()] },
          },
        )
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 4]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 20 }),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
            },
          },
        )
        .unwrap();
      propagateTransforms(world);
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      expect(temporalUpscaler.inspectThinGeometry().persistentCoverageBytes).toBe(32 * 32 * 4 * 2);
      expect(temporalUpscaler.inspectHistoryBudget(32, 32, 1.0).coverageHistoryBytes).toBe(
        32 * 32 * 4 * 2,
      );

      temporalUpscaler.setThinGeometryDetection(false);
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      expect(temporalUpscaler.inspectThinGeometry().active).toBe(false);
      expect(temporalUpscaler.inspectThinGeometry().persistentCoverageBytes).toBe(0);
      expect(temporalUpscaler.inspectHistoryBudget(32, 32, 1.0).coverageHistoryBytes).toBe(0);
    } finally {
      host.dispose();
      kernel.dispose();
      native.destroy();
    }

    // 4. Real Dawn GPU raster fallback execution, real missing-material-input execution, in-place transparent scope, and zero CPU classification cost when off:
    let rec0: RecorderAttachment | null = null;
    const { kernel: k2, native: n2 } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(dev) {
        rec0 = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    });
    const hostRaster = KernelRenderHost.create(k2, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    let finishHookLookups = 0;
    const templatesMap = {
      'stage235::animated_foliage': CUSTOM_ANIMATED_FOLIAGE_WGSL,
      'stage235::unclassified_finish': UNCLASSIFIED_FINISH_SURFACE_WGSL,
    };
    const countedTemplates = new Proxy(templatesMap, {
      get(target, prop, receiver) {
        if (prop === 'stage235::unclassified_finish') finishHookLookups += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const baseReg = createShaderAwareRegistry(countedTemplates);
    const w2 = new World({ assets: baseReg.proxy });
    const customMatH = baseReg.registerCustomMaterial(
      Materials.standard({
        surfaceModule: 'stage235::unclassified_finish',
        parameters: [{ name: 'gain', type: 'f32', default: 1.0 }],
        values: { gain: 1.0 },
      }),
    );
    const glassBlendMatH = baseReg.base
      .create(
        Materials.unlit([0.6, 0.7, 0.9, 0.35], {
          queue: 3000,
          renderState: {
            depthWriteEnabled: false,
            blend: {
              color: {
                operation: 'add',
                srcFactor: 'src-alpha',
                dstFactor: 'one-minus-src-alpha',
              },
              alpha: {
                operation: 'add',
                srcFactor: 'one',
                dstFactor: 'one-minus-src-alpha',
              },
            },
          },
        }),
      )
      .unwrap();
    const box2 = baseReg.base.create(createBoxGeometry(1.2, 1.2, 0.2).unwrap()).unwrap();
    const custEnt = w2
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: box2 } },
        { component: MeshRenderer, data: { materials: [customMatH] } },
      )
      .unwrap();
    w2.spawn(
      { component: Transform, data: { pos: new Float32Array([0, 0, 0.6]) } },
      { component: MeshFilter, data: { assetHandle: box2 } },
      { component: MeshRenderer, data: { materials: [glassBlendMatH] } },
    ).unwrap();
    w2.spawn({
      component: DirectionalLight,
      data: {
        direction: new Float32Array([0, 0, -1]),
        color: new Float32Array([1, 1, 1]),
        intensity: 4,
      },
    }).unwrap();
    w2.spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array([0, 0, 4]),
          quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
        },
      },
      {
        component: Camera,
        data: {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 20 }),
          tonemap: TONEMAP_NONE,
          exposure: 1.0,
        },
      },
    ).unwrap();
    propagateTransforms(w2);

    try {
      // (a) Real Dawn GPU raster TemporalUpscaler execution (`supportsCompute: false, thinGeometryDetection: true`):
      const realRasterTemporalUpscaler = hostRaster
        .enableTemporalUpscaler({
          supportsCompute: false,
          rgba16floatRenderable: true,
          maxColorAttachments: 8,
          maxColorAttachmentBytesPerSample: 64,
          thinGeometryDetection: true,
        })
        .unwrap();
      await n2.queue.onSubmittedWorkDone();
      const pTape = requireRecorder(rec0).captureFrame();
      (await requireRecorder(rec0).frameBoundary()).unwrap();
      hostRaster.renderWorld(w2, { width: 32, height: 32 }).unwrap();
      await n2.queue.onSubmittedWorkDone();
      (await requireRecorder(rec0).frameBoundary()).unwrap();
      const rasterPasses = summarizePasses(
        buildFrameModel(decodeTape((await pTape).unwrap().bytes).unwrap()),
      ).map((p) => p.label ?? '');
      expect(realRasterTemporalUpscaler.inspectThinGeometry()).toMatchObject({
        requested: true,
        active: false,
        disableReason: 'disabled-raster-fallback',
        coverageInputStatus: 'inactive',
        persistentCoverageBytes: 0,
      });
      expect(rasterPasses.some((l) => l.includes('temporal-upscaler-reconstruct'))).toBe(true);
      expect(rasterPasses.some((l) => l.includes('temporal-upscaler-detect-thin-geometry'))).toBe(
        false,
      );
    } finally {
      hostRaster.dispose();
    }

    // (b) Zero CPU finish-hook classification work on cold start & material edit when thinGeometryDetection is false, vs > 0 when true, plus in-place translucency status & real missing-material-input GPU execution:
    const hostMiss = KernelRenderHost.create(k2, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    try {
      const temporalUpscaler2 = hostMiss
        .enableTemporalUpscaler({ renderScale: 1.0, thinGeometryDetection: false })
        .unwrap();
      finishHookLookups = 0;
      // Initial frame compiles the custom material's render pipelines once; subsequent frames and Transform/uniform updates
      // with thinGeometryDetection=false perform zero customSurfaceDefinesFinishHook lookups, whereas enabling
      // thinGeometryDetection=true invokes finish-hook material classification on the existing material without recompilation:
      // Direct cold-start + material-edit bridge gate verification (0 finish-hook/classification work when emitMaterialClassification is false):
      let coldHookCalls = 0;
      const sampleCustomMat = Materials.standard({
        surfaceModule: 'stage235::unclassified_finish',
        parameters: [{ name: 'gain', type: 'f32', default: 1.0 }],
        values: { gain: 1.0 },
      });
      const editedCustomMat = Materials.standard({
        surfaceModule: 'stage235::unclassified_finish',
        parameters: [{ name: 'gain', type: 'f32', default: 1.0 }],
        values: { gain: 2.0 },
      });
      let currentMat = sampleCustomMat;
      const makeBridgeExtra = (emitMaterialClassification: boolean) =>
        buildBridgeVelocityEntityExtra({
          writeAllStaticVelocity: false,
          emitMaterialClassification,
          isNonSurfaceMesh: () => false,
          readMaterial: () => currentMat,
          isSingleLayerMedium: () => false,
          hasUntrackedDisp: () => false,
          hasFinishHook: () => {
            coldHookCalls += 1;
            return true;
          },
          resolveLodChain: () => undefined,
        });
      const offExtra = makeBridgeExtra(false);
      // Cold start + material edit while disabled:
      expect(
        offExtra.resolveVelocityMaterial?.(1, { meshHandle: 1, materialHandles: [1] })
          ?.materialClass,
      ).toBe(0);
      currentMat = editedCustomMat;
      expect(
        offExtra.resolveVelocityMaterial?.(1, { meshHandle: 1, materialHandles: [1] })
          ?.materialClass,
      ).toBe(0);
      expect(coldHookCalls).toBe(0);
      // Enabling emitMaterialClassification runs classification on the single material source of truth:
      const onExtra = makeBridgeExtra(true);
      expect(
        onExtra.resolveVelocityMaterial?.(1, { meshHandle: 1, materialHandles: [1] })
          ?.materialClass,
      ).toBe(5);
      expect(coldHookCalls).toBe(1);

      // End-to-end host verification: once pipeline & custom-velocity shaders are warmed, frames while thinGeometryDetection=false
      // perform 0 finish-hook template lookups, whereas enabling thinGeometryDetection=true triggers finish-hook classification:
      hostMiss.renderWorld(w2, { width: 32, height: 32 }).unwrap();
      w2.set(custEnt, Transform, { pos: new Float32Array([0.05, 0, 0]) }).unwrap();
      propagateTransforms(w2);
      hostMiss.renderWorld(w2, { width: 32, height: 32 }).unwrap();
      finishHookLookups = 0;
      w2.set(custEnt, Transform, { pos: new Float32Array([0.1, 0, 0]) }).unwrap();
      propagateTransforms(w2);
      hostMiss.renderWorld(w2, { width: 32, height: 32 }).unwrap();
      const lookupsWhileDisabled = finishHookLookups;
      // Only custom-velocity WPO check reads the template once; customSurfaceDefinesFinishHook adds 0 reads while disabled:
      expect(lookupsWhileDisabled).toBe(1);
      expect(temporalUpscaler2.inspectTranslucency().capabilityStatus).toBe(
        'in-place-transparent-no-separate-translucency-target',
      );

      // Enabling thinGeometryDetection adds the customSurfaceDefinesFinishHook lookup (+1 -> 2):
      finishHookLookups = 0;
      temporalUpscaler2.setThinGeometryDetection(true);
      w2.set(custEnt, Transform, { pos: new Float32Array([0.15, 0, 0]) }).unwrap();
      propagateTransforms(w2);
      hostMiss.renderWorld(w2, { width: 32, height: 32 }).unwrap();
      expect(finishHookLookups).toBeGreaterThan(lookupsWhileDisabled);

      // Install pre-TemporalUpscaler stripper to test real GPU `missing-material-input` without luminance guessing:
      hostMiss
        .installKernelFeature({
          name: 'stage235.strip-material-input',
          stage: 'before-post',
          before: ['kernel.temporalUpscaler'],
          enabled: true,
          install(_b, targets) {
            if (targets.extras) {
              delete (targets.extras as Record<string, unknown>)[
                TEMPORAL_UPSCALER_MATERIAL_CLASS_EXTRA_KEY
              ];
            }
            return ok(undefined);
          },
        })
        .unwrap();
      hostMiss.renderWorld(w2, { width: 32, height: 32 }).unwrap();
      const missGrid = await captureHostGrid(n2, requireRecorder(rec0), () => {
        hostMiss.renderWorld(w2, { width: 32, height: 32 }).unwrap();
      });
      const missTrace = traceSinglePixelOnGrid(missGrid, undefined, 4, 'primary', 16, 16);
      expect(temporalUpscaler2.inspectThinGeometry().coverageInputStatus).toBe(
        'missing-material-input',
      );
      expect(missTrace.stage235?.materialClassCode).toBeNull();
      expect(missTrace.stage235?.materialClassLabel).toBe('missing');
      expect(missTrace.stage235?.historyRelaxationWeight).toBe(0);
      expect(missTrace.stage235?.provenance).toBe('missing');
    } finally {
      requireRecorder(rec0).dispose();
      hostMiss.dispose();
      k2.dispose();
      n2.destroy();
    }
  });

  it('Part 1: classifies identical-shape identical-albedo Unlit / Regular Lit / Two-Sided Foliage / Hair / Unclassified Custom across Forward, Full Deferred, and Compact Deferred GBuffer & all 4 ShadingRanges', {
    timeout: 240_000,
  }, async () => {
    // 1. ShadingRange = 'foliage' (0): only Two-Sided Foliage gets 1.0 target coverage & >0 relaxation;
    //    Unlit -> 0.0, Regular Lit -> 0.5 (binary 0), Hair -> 0.5 (binary 0), Unclassified Custom -> 0.0:
    const fUnlit = await runHostThinMaterialScenario({
      kind: 'unlit',
      shadingRange: 'foliage',
      renderPath: 'forward',
    });
    const fLit = await runHostThinMaterialScenario({
      kind: 'default-lit',
      shadingRange: 'foliage',
      renderPath: 'forward',
    });
    const fFoliage = await runHostThinMaterialScenario({
      kind: 'two-sided-foliage',
      shadingRange: 'foliage',
      renderPath: 'forward',
    });
    const fHair = await runHostThinMaterialScenario({
      kind: 'hair',
      shadingRange: 'foliage',
      renderPath: 'forward',
    });
    const fCustom = await runHostThinMaterialScenario({
      kind: 'unclassified-custom',
      shadingRange: 'foliage',
      renderPath: 'forward',
    });

    expect(fUnlit.centerMatCode).toBe(1);
    expect(fUnlit.centerMatCoverage).toBe(0);
    expect(fUnlit.borderRelaxWeight).toBe(0);

    expect(fLit.centerMatCode).toBe(2);
    expect(fLit.centerMatCoverage).toBeCloseTo(0.5, 2);
    expect(fLit.borderRelaxWeight).toBe(0);

    expect(fFoliage.centerMatCode).toBe(3);
    expect(fFoliage.centerMatCoverage).toBeCloseTo(1.0, 2);
    expect(fFoliage.borderRelaxWeight).toBeCloseTo(76 / 127, 2);

    expect(fHair.centerMatCode).toBe(4);
    expect(fHair.centerMatCoverage).toBeCloseTo(0.5, 2);
    expect(fHair.borderRelaxWeight).toBe(0);

    expect(fCustom.inspect.coverageInputStatus).toBe('unclassified-material');
    expect(fCustom.centerMatCode).toBe(5);
    expect(fCustom.centerMatCoverage).toBe(0);
    expect(fCustom.borderRelaxWeight).toBe(0);

    // 2. ShadingRange = 'foliage-and-hair' (1) activates Hair (1.0) while keeping Regular Lit (0.5 -> 0) and Unlit (0):
    const fhHair = await runHostThinMaterialScenario({
      kind: 'hair',
      shadingRange: 'foliage-and-hair',
      renderPath: 'forward',
    });
    const fhLit = await runHostThinMaterialScenario({
      kind: 'default-lit',
      shadingRange: 'foliage-and-hair',
      renderPath: 'forward',
    });
    expect(fhHair.centerMatCoverage).toBeCloseTo(1.0, 2);
    expect(fhHair.borderRelaxWeight).toBeCloseTo(76 / 127, 2);
    expect(fhLit.centerMatCoverage).toBeCloseTo(0.5, 2);
    expect(fhLit.borderRelaxWeight).toBe(0);

    // 3. ShadingRange = 'all' (2) activates Regular Lit (1.0) while STILL keeping Unlit strictly at 0:
    const allLit = await runHostThinMaterialScenario({
      kind: 'default-lit',
      shadingRange: 'all',
      renderPath: 'forward',
    });
    const allUnlit = await runHostThinMaterialScenario({
      kind: 'unlit',
      shadingRange: 'all',
      renderPath: 'forward',
    });
    expect(allLit.centerMatCoverage).toBeCloseTo(1.0, 2);
    expect(allLit.borderRelaxWeight).toBeCloseTo(76 / 127, 2);
    expect(allUnlit.centerMatCoverage).toBe(0);
    expect(allUnlit.borderRelaxWeight).toBe(0);

    // 4. ShadingRange = 'varying' (3, default) keeps Regular Lit at 0.5 (ceil -> 1.0 lightweight) and Foliage at 1.0, Unlit at 0:
    const varLit = await runHostThinMaterialScenario({
      kind: 'default-lit',
      shadingRange: 'varying',
      renderPath: 'forward',
    });
    const varUnlit = await runHostThinMaterialScenario({
      kind: 'unlit',
      shadingRange: 'varying',
      renderPath: 'forward',
    });
    expect(varLit.centerMatCoverage).toBeCloseTo(0.5, 2);
    expect(varLit.borderRelaxWeight).toBeCloseTo(76 / 127, 2);
    expect(varUnlit.centerMatCoverage).toBe(0);
    expect(varUnlit.borderRelaxWeight).toBe(0);

    // 5. Full Deferred GBuffer & Compact Deferred GBuffer decode GBuffer materials directly (default-lit & two-sided-foliage)
    //    plus forward-only overrides (unlit & hair):
    for (const compactGbuffer of [false, true]) {
      const defFoliage = await runHostThinMaterialScenario({
        kind: 'two-sided-foliage',
        shadingRange: 'foliage',
        renderPath: 'deferred',
        compactGbuffer,
      });
      const defLit = await runHostThinMaterialScenario({
        kind: 'default-lit',
        shadingRange: 'foliage',
        renderPath: 'deferred',
        compactGbuffer,
      });
      const defUnlit = await runHostThinMaterialScenario({
        kind: 'unlit',
        shadingRange: 'all',
        renderPath: 'deferred',
        compactGbuffer,
      });
      const defHair = await runHostThinMaterialScenario({
        kind: 'hair',
        shadingRange: 'foliage-and-hair',
        renderPath: 'deferred',
        compactGbuffer,
      });
      expect(defFoliage.inspect.coverageInputStatus).toBe('deferred-gbuffer-with-forward-override');
      expect(defFoliage.centerMatCode).toBe(3);
      expect(defFoliage.centerMatCoverage).toBeCloseTo(1.0, 2);
      expect(defFoliage.borderRelaxWeight).toBeCloseTo(76 / 127, 2);

      expect(defLit.centerMatCode).toBe(2);
      expect(defLit.centerMatCoverage).toBeCloseTo(0.5, 2);
      expect(defLit.borderRelaxWeight).toBe(0);

      expect(defUnlit.centerMatCode).toBe(1);
      expect(defUnlit.centerMatCoverage).toBe(0);
      expect(defUnlit.borderRelaxWeight).toBe(0);

      expect(defHair.centerMatCode).toBe(4);
      expect(defHair.centerMatCoverage).toBeCloseTo(1.0, 2);
      expect(defHair.borderRelaxWeight).toBeCloseTo(76 / 127, 2);
    }
  });

  it('Part 2: accumulates multi-frame partial coverage history on subpixel foliage cluster, excludes hasPixelAnimation, preserves 16x16 workgroup seam, and isolates uncommitted coverageSlot writes on discard', {
    timeout: 240_000,
  }, async () => {
    // 1. Explicit hasPixelAnimation on identical Two-Sided Foliage zeros relaxation weight:
    const animRes = await runHostThinMaterialScenario({
      kind: 'two-sided-foliage',
      shadingRange: 'foliage',
      hasPixelAnimation: true,
    });
    expect(animRes.borderRelaxWeight).toBe(0);

    // 2. Multi-frame jittered foliage cluster builds partial coverage (0 < cov < 1) with Student-t acceptance,
    //    foliage dilation > varying regular-lit undilated relaxation, and uncommitted discard isolation:
    let recorder: RecorderAttachment | undefined;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(dev) {
        recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    });
    if (!recorder) throw new Error('Expected Dawn recorder');

    const runCluster = async (
      kind: 'two-sided-foliage' | 'default-lit' | 'unlit',
      shadingRange: 'foliage' | 'varying' = 'foliage',
    ) => {
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const assets = new AssetRegistry();
      const world = new World({ assets });
      try {
        const temporalUpscaler = host
          .enableTemporalUpscaler({
            renderScale: 1.0,
            thinGeometryDetection: true,
            thinGeometryShadingRange: shadingRange,
            thinGeometryMinKeepLineContrast: 2.0, // Disable intensity-line fallback (> 1.0 GLuma) so relaxation comes purely from partial coverage!
          })
          .unwrap();
        const bg = assets.create(createBoxGeometry(8, 8, 0.2).unwrap()).unwrap();
        const leaf = assets.create(createBoxGeometry(0.08, 0.08, 0.05).unwrap()).unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, -2.0]) } },
            { component: MeshFilter, data: { assetHandle: bg } },
            {
              component: MeshRenderer,
              data: {
                materials: [assets.create(Materials.unlit([0.02, 0.02, 0.02, 1])).unwrap()],
              },
            },
          )
          .unwrap();
        const mat =
          kind === 'unlit'
            ? Materials.unlit([0.85, 0.85, 0.85, 1])
            : kind === 'default-lit'
              ? Materials.standard({ baseColor: [0.85, 0.85, 0.85, 1], roughness: 0.8 })
              : Materials.surface({
                  shadingModel: 'two-sided-foliage',
                  baseColor: [0.85, 0.85, 0.85, 1],
                  roughness: 0.8,
                });
        const matH = assets.create(mat).unwrap();
        for (let iy = -5; iy <= 5; iy++) {
          for (let ix = -5; ix <= 5; ix++) {
            const xOff = ix * 0.19 + (iy & 1) * 0.095;
            const yOff = iy * 0.19;
            const zOff = ((ix + iy) & 1) === 0 ? 0.16 : -0.16;
            world
              .spawn(
                { component: Transform, data: { pos: new Float32Array([xOff, yOff, zOff]) } },
                { component: MeshFilter, data: { assetHandle: leaf } },
                { component: MeshRenderer, data: { materials: [matH] } },
              )
              .unwrap();
          }
        }
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([0, 0, -1]),
              color: new Float32Array([1, 1, 1]),
              intensity: 6.28,
            },
          })
          .unwrap();
        const camEnt = world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([0, 0, 4]),
                quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
              },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
                tonemap: TONEMAP_NONE,
                exposure: 1.0,
              },
            },
          )
          .unwrap();
        propagateTransforms(world);

        for (let f = 0; f < 8; f++) {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        }
        const grid = await captureHostGrid(native, requireRecorder(recorder), () => {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        });

        let partialCount = 0;
        let relaxedCount = 0;
        let maxClusterRelax = 0;
        let seamDiffMax = 0;
        for (let y = 8; y <= 23; y++) {
          for (let x = 8; x <= 23; x++) {
            const tr = traceSinglePixelOnGrid(grid, undefined, 8, 'primary', x, y);
            const cov = tr.stage235?.updatedHistoryCoverage ?? 0;
            if (cov > 0.05 && cov < 0.95 && tr.stage235?.sameDistribution === true) {
              partialCount += 1;
            }
            if ((tr.stage235?.historyRelaxationWeight ?? 0) > 1 / 127) {
              relaxedCount += 1;
            }
            maxClusterRelax = Math.max(maxClusterRelax, tr.stage235?.historyRelaxationWeight ?? 0);
          }
          const r15 =
            traceSinglePixelOnGrid(grid, undefined, 8, 'primary', 15, y).stage235
              ?.updatedHistoryCoverage ?? 0;
          const r16 =
            traceSinglePixelOnGrid(grid, undefined, 8, 'primary', 16, y).stage235
              ?.updatedHistoryCoverage ?? 0;
          seamDiffMax = Math.max(seamDiffMax, Math.abs(r15 - r16));
        }

        // Verify uncommitted frame discard leaves coverageSlot.read untouched:
        const pool = temporalUpscaler.getHistoryPool();
        const camKey = `camera:${Number(camEnt)}`;
        const peekCov = () =>
          pool.peek(`kernel.temporalUpscaler.${camKey}.coverage-history`, camKey);
        const beforeSlot = peekCov();
        const committedReadId = beforeSlot?.read;
        host.beginFrameBatch();
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        host.abortFrameBatch();
        const afterDiscardSlot = peekCov();

        return {
          partialCount,
          relaxedCount,
          maxClusterRelax,
          seamDiffMax,
          committedReadId,
          afterDiscardReadId: afterDiscardSlot?.read,
        };
      } finally {
        host.dispose();
      }
    };

    try {
      const fol = await runCluster('two-sided-foliage', 'foliage');
      const litFoliageRange = await runCluster('default-lit', 'foliage');
      const litVarying = await runCluster('default-lit', 'varying');
      const unl = await runCluster('unlit', 'varying');

      expect(fol.partialCount).toBeGreaterThan(0);
      expect(fol.maxClusterRelax).toBeGreaterThan(0.1);
      expect(fol.seamDiffMax).toBeLessThan(1.0);
      expect(fol.committedReadId).toBeDefined();
      expect(fol.afterDiscardReadId).toBe(fol.committedReadId);

      // Under 'foliage', regular lit & unlit clusters have zero partial coverage & zero relaxation:
      expect(litFoliageRange.partialCount).toBe(0);
      expect(litFoliageRange.maxClusterRelax).toBe(0);
      expect(unl.partialCount).toBe(0);
      expect(unl.maxClusterRelax).toBe(0);
      // Under 'varying', regular lit accumulates partial coverage without 5x5 spatial dilation,
      // whereas foliage 2-pass spatial dilation spreads relaxation across a wider pixel footprint:
      expect(litVarying.partialCount).toBeGreaterThan(0);
      expect(fol.relaxedCount).toBeGreaterThan(litVarying.relaxedCount);
    } finally {
      recorder.dispose();
      kernel.dispose();
      native.destroy();
    }

    // Tight matched-phase 16x16 workgroup seam verification (interior x=7|8 vs cross-workgroup x=15|16)
    // within quantization tolerance (<= 1/127 weight, <= 1/63 coverage) + corrupted-overscan falsifier:
    const cleanSeam = await runMatchedPhaseWorkgroupSeamExperiment('none');
    const brokenSeam = await runMatchedPhaseWorkgroupSeamExperiment('corrupt-tile-overscan');
    expect(cleanSeam.interiorPeakWeight).toBeGreaterThan(0.35);
    expect(cleanSeam.seamPeakWeight).toBeGreaterThan(0.35);
    expect(cleanSeam.maxWeightDiff).toBeLessThanOrEqual(1 / 127 + 1e-5);
    expect(cleanSeam.maxCoverageDiff).toBeLessThanOrEqual(1 / 63 + 1e-5);
    // Corrupting the 8-pixel tile overscan halo deterministically breaks the 15|16 boundary:
    expect(brokenSeam.maxWeightDiff).toBeGreaterThan(0.15);
  });

  it('Part 3: verifies TemporalUpscalerWeightRelaxation 0.6 quadratic trimming + HadTranslucency bit and 2-step LerpClamp3x3 (> 1/127 gate, missed-jitter flat box, 16x16 seam parity)', {
    timeout: 240_000,
  }, async () => {
    // 1. TemporalUpscalerWeightRelaxation direct GPU sweep across TranslucencyRatio:
    const rZero = await runWeightRelaxationLab(rhiDevice, {
      opaqueRgb: [0.5, 0.5, 0.5],
      transRgba: [0.0, 0.0, 0.0, 1.0], // ratio = 0.0 -> lerp = 1.0
      initialWeight: 0.8,
      isClusterHole: true,
      initialCoverageByte: 200,
    });
    const rMid = await runWeightRelaxationLab(rhiDevice, {
      opaqueRgb: [0.4, 0.4, 0.4],
      transRgba: [0.08, 0.08, 0.08, 0.8], // moderate ratio in (0.05, 0.6) -> quadratic decay
      initialWeight: 0.8,
      isClusterHole: true,
      initialCoverageByte: 200,
    });
    const rMidNonHole = await runWeightRelaxationLab(rhiDevice, {
      opaqueRgb: [0.4, 0.4, 0.4],
      transRgba: [0.08, 0.08, 0.08, 0.8], // !isClusterHole & ratio < 0.6 -> preserved (lerp = 1.0)!
      initialWeight: 0.8,
      isClusterHole: false,
      initialCoverageByte: 200,
    });
    const rHigh = await runWeightRelaxationLab(rhiDevice, {
      opaqueRgb: [0.1, 0.1, 0.1],
      transRgba: [0.7, 0.7, 0.7, 0.15], // ratio > 0.6 -> weight = 0 & HadTranslucency bit (0x2)!
      initialWeight: 0.8,
      isClusterHole: false,
      initialCoverageByte: 200,
      useIntensityLine: true,
      useTranslucencyBit: true,
    });
    const rHighNoLine = await runWeightRelaxationLab(rhiDevice, {
      opaqueRgb: [0.1, 0.1, 0.1],
      transRgba: [0.7, 0.7, 0.7, 0.15], // ratio > 0.6 without intensity line -> HadTranslucency bit (0x1)!
      initialWeight: 0.8,
      isClusterHole: true,
      initialCoverageByte: 200,
      useIntensityLine: false,
      useTranslucencyBit: true,
    });

    expect(rZero.relaxedWeight).toBeCloseTo(101 / 127, 3);
    expect(rZero.coverageByte).toBe(200);
    expect(rMid.relaxedWeight).toBeGreaterThan(0.02);
    expect(rMid.relaxedWeight).toBeLessThan(rZero.relaxedWeight - 0.1);
    expect(rMidNonHole.relaxedWeight).toBeCloseTo(rZero.relaxedWeight, 3);
    expect(rHigh.relaxedWeight).toBe(0);
    expect(rHigh.coverageByte).toBe(2); // 0x2 = HadTranslucency bit with intensity line enabled
    expect(rHighNoLine.relaxedWeight).toBe(0);
    expect(rHighNoLine.coverageByte).toBe(1); // 0x1 = HadTranslucency bit without intensity line

    // 2. 2-step LerpClamp3x3 in temporal-upscaler-measure:
    // (a) Strict `> 1.0 / 127.0` threshold: relax = 0 vs 1/127 (identical!) vs 2/127 (relaxed!):
    const stepCi = (x: number) =>
      (x >= 8 ? [0.9, 0.9, 0.9, 1] : [0.1, 0.1, 0.1, 1]) as readonly [
        number,
        number,
        number,
        number,
      ];
    const m0 = await runMeasureLerpClampLab(rhiDevice, {
      width: 16,
      height: 16,
      clampedInputAt: stepCi,
      clampedHistoryAt: () => [1.15, 1.15, 1.15, 0.5],
      relaxAt: () => 0.0,
    });
    const m1 = await runMeasureLerpClampLab(rhiDevice, {
      width: 16,
      height: 16,
      clampedInputAt: stepCi,
      clampedHistoryAt: () => [1.15, 1.15, 1.15, 0.5],
      relaxAt: () => 1.0 / 127.0,
    });
    const m2 = await runMeasureLerpClampLab(rhiDevice, {
      width: 16,
      height: 16,
      clampedInputAt: stepCi,
      clampedHistoryAt: () => [1.15, 1.15, 1.15, 0.5],
      relaxAt: () => 2.0 / 127.0,
    });
    expect(m1.energyAt(8, 8)[0]).toBe(m0.energyAt(8, 8)[0]);
    expect(m2.energyAt(8, 8)[0]).toBeLessThan(m0.energyAt(8, 8)[0] - 0.002);

    // (b) Missed-jitter flat input box (inputBoxSize = 0, input = 0.10, history = 0.80) across 32x32
    //     verifies both flat-box interpolation AND 16x16 workgroup boundary seam parity at (15,15)/(16,16) vs (10,10):
    const mFlatOff = await runMeasureLerpClampLab(rhiDevice, {
      width: 32,
      height: 32,
      clampedInputAt: () => [0.1, 0.1, 0.1, 1],
      clampedHistoryAt: () => [0.8, 0.8, 0.8, 0.5],
      relaxAt: () => 0.0,
    });
    const mFlatHalf = await runMeasureLerpClampLab(rhiDevice, {
      width: 32,
      height: 32,
      clampedInputAt: () => [0.1, 0.1, 0.1, 1],
      clampedHistoryAt: () => [0.8, 0.8, 0.8, 0.5],
      relaxAt: () => 0.5,
    });
    const mFlatFull = await runMeasureLerpClampLab(rhiDevice, {
      width: 32,
      height: 32,
      clampedInputAt: () => [0.1, 0.1, 0.1, 1],
      clampedHistoryAt: () => [0.8, 0.8, 0.8, 0.5],
      relaxAt: () => 1.0,
    });
    expect(mFlatOff.energyAt(10, 10)[0]).toBeCloseTo(0.6987, 2);
    expect(mFlatHalf.energyAt(10, 10)[0]).toBeCloseTo(0.3489, 2);
    expect(mFlatFull.energyAt(10, 10)[0]).toBe(0);
    // Exact 22x22 LDS 3-pixel apron yields zero 16x16 workgroup seam discrepancy:
    expect(mFlatHalf.energyAt(15, 15)[0]).toBe(mFlatHalf.energyAt(10, 10)[0]);
    expect(mFlatHalf.energyAt(16, 16)[0]).toBe(mFlatHalf.energyAt(10, 10)[0]);
  });

  it('Part 4: validates glass crossing, leaf departure, and light change across all 5 signals plus 3 fault injections (zero-coverage, permanent-relaxation, ignore-translucency)', {
    timeout: 240_000,
  }, async () => {
    // 1. Glass crossing + Fault #3 ('ignore-translucency'):
    const foliageNoGlass = await runHostThinMaterialScenario({
      kind: 'two-sided-foliage',
      shadingRange: 'foliage',
    });
    const foliageWithGlass = await runHostThinMaterialScenario({
      kind: 'two-sided-foliage',
      shadingRange: 'foliage',
      glassOverlay: { transRgba: [0.65, 0.65, 0.65, 0.2], opaqueRgb: [0.15, 0.15, 0.15] },
    });
    const foliageIgnoreGlassFault = await runHostThinMaterialScenario({
      kind: 'two-sided-foliage',
      shadingRange: 'foliage',
      faultInjection: 'ignore-translucency',
      glassOverlay: { transRgba: [0.65, 0.65, 0.65, 0.2], opaqueRgb: [0.15, 0.15, 0.15] },
    });

    expect(foliageNoGlass.centerMatCode).toBe(3);
    expect(foliageNoGlass.borderRelaxWeight).toBeCloseTo(76 / 127, 2);
    // Glass crossing trims relaxation to 0 and marks HadTranslucency bit:
    expect(foliageWithGlass.borderRelaxWeight).toBe(0);
    expect(foliageWithGlass.borderHadTranslucency).toBe(true);
    // Fault #3 ('ignore-translucency') fails to trim relaxation under glass and leaves HadTranslucency false:
    expect(foliageIgnoreGlassFault.borderRelaxWeight).toBeCloseTo(76 / 127, 2);
    expect(foliageIgnoreGlassFault.borderHadTranslucency).toBe(false);

    // 2. Fault #1 ('zero-coverage') vs normal on thin foliage:
    const foliageZeroCovFault = await runHostThinMaterialScenario({
      kind: 'two-sided-foliage',
      shadingRange: 'foliage',
      faultInjection: 'zero-coverage',
    });
    expect(foliageZeroCovFault.centerMatCode).toBe(0);
    expect(foliageZeroCovFault.borderHistoryCoverage).toBe(0);
    expect(foliageZeroCovFault.borderRelaxWeight).toBe(0);

    // 3. Leaf departure, light source change, and Fault #2 ('permanent-relaxation') ghosting counterproof:
    let recorder: RecorderAttachment | undefined;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(dev) {
        recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    });
    if (!recorder) throw new Error('Expected Dawn recorder');

    const spawnLeafScene = () => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const bg = assets.create(createBoxGeometry(8, 8, 0.2).unwrap()).unwrap();
      const leaf = assets.create(createBoxGeometry(0.14, 4.0, 0.1).unwrap()).unwrap();
      const bark = assets.create(createBoxGeometry(0.22, 4.0, 0.05).unwrap()).unwrap();
      const darkUnlitMat = assets.create(Materials.unlit([0.02, 0.02, 0.02, 1])).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, -2.0]) } },
          { component: MeshFilter, data: { assetHandle: bg } },
          { component: MeshRenderer, data: { materials: [darkUnlitMat] } },
        )
        .unwrap();
      const barkEnt = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([2.0, 0, -0.08]) } },
          { component: MeshFilter, data: { assetHandle: bark } },
          { component: MeshRenderer, data: { materials: [darkUnlitMat] } },
        )
        .unwrap();
      const leafEnt = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0.072, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: leaf } },
          {
            component: MeshRenderer,
            data: {
              materials: [
                assets
                  .create(
                    Materials.surface({
                      shadingModel: 'two-sided-foliage',
                      baseColor: [0.9, 0.9, 0.9, 1],
                      roughness: 0.8,
                    }),
                  )
                  .unwrap(),
              ],
            },
          },
        )
        .unwrap();
      const sunEnt = world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0, 0, -1]),
            color: new Float32Array([1, 1, 1]),
            intensity: 6.28,
          },
        })
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 4]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
            },
          },
        )
        .unwrap();
      propagateTransforms(world);
      return { world, leafEnt, barkEnt, sunEnt };
    };

    const runLightChangeTimeline = async () => {
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const { world, sunEnt } = spawnLeafScene();
      try {
        host
          .enableTemporalUpscaler({
            renderScale: 1.0,
            thinGeometryDetection: true,
            thinGeometryShadingRange: 'foliage',
          })
          .unwrap();
        for (let f = 0; f < 4; f++) {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        }
        const brightGrid = await captureHostGrid(native, requireRecorder(recorder), () => {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        });
        const brightTrace = traceSinglePixelOnGrid(brightGrid, undefined, 5, 'primary', 16, 16);

        world
          .set(sunEnt, DirectionalLight, {
            direction: new Float32Array([0, 0, -1]),
            color: new Float32Array([1, 1, 1]),
            intensity: 0.9,
          })
          .unwrap();
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        const dimEarlyGrid = await captureHostGrid(native, requireRecorder(recorder), () => {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        });
        const dimEarlyTrace = traceSinglePixelOnGrid(dimEarlyGrid, undefined, 7, 'primary', 16, 16);
        for (let f = 0; f < 14; f++) {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        }
        const dimGrid = await captureHostGrid(native, requireRecorder(recorder), () => {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        });
        const dimTrace = traceSinglePixelOnGrid(dimGrid, undefined, 22, 'primary', 16, 16);
        const dimBorder = traceSinglePixelOnGrid(dimGrid, undefined, 22, 'primary', 15, 16);
        return {
          brightLuma: brightTrace.finalBlend.finalOutputColor.value?.[0] ?? 0,
          dimEarlyLuma: dimEarlyTrace.finalBlend.finalOutputColor.value?.[0] ?? 0,
          dimLuma: dimTrace.finalBlend.finalOutputColor.value?.[0] ?? 0,
          dimMatCode: dimTrace.stage235?.materialClassCode ?? null,
          dimHistCov: dimBorder.stage235?.updatedHistoryCoverage ?? null,
          dimRelax: Math.max(
            dimTrace.stage235?.historyRelaxationWeight ?? 0,
            dimBorder.stage235?.historyRelaxationWeight ?? 0,
          ),
          dimClampMinFactor: dimTrace.stage235?.clampMinFactor ?? null,
        };
      } finally {
        host.dispose();
      }
    };

    const runDepartureTimeline = async (fault: 'none' | 'permanent-relaxation') => {
      const origCreateSm = native.createShaderModule.bind(native);
      if (fault !== 'none') {
        installTestOnlyThinFaultShaderPatch(native, fault);
      }
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const { world, leafEnt } = spawnLeafScene();
      if (!world.assets) throw new Error('World assets registry missing');
      const wideLeafMesh = world.assets.create(createBoxGeometry(0.22, 4.0, 0.1).unwrap()).unwrap();
      world.set(leafEnt, MeshFilter, { assetHandle: wideLeafMesh }).unwrap();
      const darkBarkMat = world.assets.create(Materials.unlit([0.02, 0.02, 0.02, 1])).unwrap();
      try {
        host
          .enableTemporalUpscaler({
            renderScale: 1.0,
            thinGeometryDetection: true,
            thinGeometryShadingRange: 'foliage',
          })
          .unwrap();
        // Converge bright foliage card for 3 frames:
        for (let f = 0; f < 3; f++) {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        }

        // Coplanar foliage card departs (exposing dark Unlit bark at identical depth z=0, isolating shading clamp from depth disocclusion):
        world.set(leafEnt, MeshRenderer, { materials: [darkBarkMat] }).unwrap();
        const departGrid = await captureHostGrid(native, requireRecorder(recorder), () => {
          host.renderWorld(world, { width: 32, height: 32 }).unwrap();
        });
        const departCenter = traceSinglePixelOnGrid(departGrid, undefined, 4, 'primary', 16, 16);
        const departBorder = traceSinglePixelOnGrid(departGrid, undefined, 4, 'primary', 15, 16);
        const bgRef = traceSinglePixelOnGrid(departGrid, undefined, 4, 'primary', 4, 4);
        return {
          departMatCode: departCenter.stage235?.materialClassCode ?? null,
          departHistCov: departBorder.stage235?.updatedHistoryCoverage ?? null,
          departRelax: Math.max(
            departCenter.stage235?.historyRelaxationWeight ?? 0,
            departBorder.stage235?.historyRelaxationWeight ?? 0,
          ),
          departClampMinFactor: departCenter.stage235?.clampMinFactor ?? null,
          departLuma: departCenter.finalBlend.finalOutputColor.value?.[0] ?? 0,
          bgBaselineLuma: bgRef.finalBlend.finalOutputColor.value?.[0] ?? 0,
        };
      } finally {
        native.createShaderModule = origCreateSm;
        host.dispose();
      }
    };

    try {
      const lightDyn = await runLightChangeTimeline();
      const normalDep = await runDepartureTimeline('none');
      const faultPermDep = await runDepartureTimeline('permanent-relaxation');

      // Light source change (all 5 signals verified): final color responds immediately and settles to dim light:
      expect(lightDyn.brightLuma).toBeGreaterThan(0.35);
      expect(lightDyn.dimEarlyLuma).toBeLessThan(lightDyn.brightLuma * 0.8);
      expect(lightDyn.dimLuma).toBeLessThan(lightDyn.brightLuma * 0.45);
      expect(lightDyn.dimMatCode).toBe(3);
      expect(lightDyn.dimHistCov).not.toBeNull();
      expect(lightDyn.dimRelax).toBeGreaterThan(0);
      expect(lightDyn.dimClampMinFactor).not.toBeNull();

      // Leaf departure (normal): pixel (16,16) now sees background Unlit bark (code 1), history coverage & relaxation drop to 0,
      // clamp rejects stale bright leaf, and final color settles near dark bark 0.02:
      expect(normalDep.departMatCode).toBe(1);
      expect(normalDep.departHistCov).toBe(0);
      expect(normalDep.departRelax).toBe(0);
      expect(normalDep.departClampMinFactor).not.toBeNull();
      expect(normalDep.departClampMinFactor ?? 1).toBeLessThan(0.5);
      expect(normalDep.departLuma).toBeLessThan(normalDep.bgBaselineLuma + 0.06);

      // Fault #2 ('permanent-relaxation'): relaxation stays stuck at 1.0 on departed background,
      // disabling shading clamp (clampMinFactor = 1.0) and leaving a severe bright ghost trail:
      expect(faultPermDep.departRelax).toBeCloseTo(1.0, 2);
      expect(faultPermDep.departClampMinFactor).toBeCloseTo(1.0, 2);
      expect(faultPermDep.departLuma).toBeGreaterThan(normalDep.departLuma + 0.15);
    } finally {
      recorder.dispose();
      kernel.dispose();
      native.destroy();
    }

    // Also verify Fault #2 gives false 1.0 relaxation on Unlit wire:
    const unlitPermFault = await runHostThinMaterialScenario({
      kind: 'unlit',
      shadingRange: 'foliage',
      faultInjection: 'permanent-relaxation',
    });
    expect(unlitPermFault.borderRelaxWeight).toBeCloseTo(1.0, 2);

    // 4. Single-host local glass enter -> occlude -> exit trajectory with unoccluded control on same foliage bar:
    const glassNormal = await runLocalGlassEnterOccludeExitTrajectory('none');
    const glassIgnored = await runLocalGlassEnterOccludeExitTrajectory('ignore-translucency');
    const normEnter = mustVal(glassNormal.find((s) => s.phase === 'enter'));
    const normOcc = mustVal(glassNormal.find((s) => s.phase === 'occlude'));
    const normExit = mustVal(glassNormal.find((s) => s.phase === 'exit'));
    const normPost = mustVal(glassNormal.find((s) => s.phase === 'post-exit'));
    const ignOcc = mustVal(glassIgnored.find((s) => s.phase === 'occlude'));
    const ignExit = mustVal(glassIgnored.find((s) => s.phase === 'exit'));

    // Before glass overlap ('enter'): both target (y=20) and control (y=8) on the same bar have partial coverage, high relaxation, and no translucency bit:
    expect([1, 3]).toContain(normEnter.targetMatCode);
    expect([1, 3]).toContain(normEnter.controlMatCode);
    expect(normEnter.targetCoverage ?? 0).toBeGreaterThan(0.15);
    expect(normEnter.targetWeight ?? 0).toBeGreaterThan(0.3);
    expect(normEnter.controlWeight ?? 0).toBeGreaterThan(0.3);
    expect(normEnter.targetHadTrans).toBe(false);

    // During local glass overlap ('occlude'): target (y=20) trims relaxation to 0 & marks HadTranslucency, while control (y=8) stays active:
    expect(normOcc.targetWeight).toBe(0);
    expect(normOcc.targetHadTrans).toBe(true);
    expect(normOcc.controlWeight ?? 0).toBeGreaterThan(0.3);
    expect(normOcc.controlHadTrans).toBe(false);

    // First frame local glass exits ('exit'): HadTranslucency history rejection keeps target relaxation at 0 and clamps away bright glass trail,
    // whereas 'ignore-translucency' retains false protection and leaves a bright ghost trail on the dark-green foliage:
    expect(normExit.targetWeight).toBe(0);
    expect(ignOcc.targetWeight ?? 0).toBeGreaterThan(0.3);
    expect(ignExit.targetWeight ?? 0).toBeGreaterThan(0.3);
    expect(ignExit.targetClampMinFactor ?? 0).toBeGreaterThan(
      (normExit.targetClampMinFactor ?? 0) + 0.25,
    );
    expect(ignExit.targetFinalRgb[0]).toBeGreaterThan(normExit.targetFinalRgb[0] + 0.06);

    // Post-exit ('post-exit'): target foliage edge cleanly recovers relaxation without affecting control:
    expect(normPost.targetWeight ?? 0).toBeGreaterThan(0.25);
    expect(normPost.targetHadTrans).toBe(false);

    // 5. Test-only 'zero-coverage-keep-class' preserves materialClassCode === 3 & scene inputs while zeroing coverage,
    //    proving measurable subpixel thin-line breakage / contrast loss on missed-jitter frames:
    const lineNormal = await runSubpixelLineZeroCoverageKeepClassComparison('none');
    const lineZeroCov = await runSubpixelLineZeroCoverageKeepClassComparison(
      'zero-coverage-keep-class',
    );
    expect(lineNormal.hitFrameMatCode).toBe(3);
    expect(lineZeroCov.hitFrameMatCode).toBe(3);
    expect(lineNormal.maxRelaxWeight).toBeGreaterThan(0.25);
    expect(lineZeroCov.maxRelaxWeight).toBe(0);
    expect(lineNormal.brokenRowCount).toBe(0);
    expect(lineZeroCov.brokenRowCount).toBeGreaterThanOrEqual(4);
    expect(lineNormal.meanLineLuma).toBeGreaterThan(lineZeroCov.meanLineLuma * 2.5);
  });

  it('Part 5: locks translucency threshold boundaries (0 / 0.6 / 1), cross-frame layout & layer transitions, toggle/DRS/failed-resize coverage lifecycle, moving-twig reprojection landing, and missing-evidence honesty', {
    timeout: 240_000,
  }, async () => {
    let recorder: RecorderAttachment | null = null;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(dev) {
        recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const temporalUpscaler = host
        .enableTemporalUpscaler({
          renderScale: 1.0,
          thinGeometryDetection: true,
          thinGeometryShadingRange: 'foliage',
          thinGeometryMinKeepLineContrast: 0.3,
          thinGeometryTranslucencyRejectionThreshold: 0.0,
        })
        .unwrap();

      const hostAssets = (
        host as unknown as {
          readonly assets: {
            createTexture: (
              desc: Record<string, unknown>,
              data: Uint8Array,
            ) => { unwrap(): TextureId };
          };
        }
      ).assets;
      const makeUniformTex = (rgba: readonly [number, number, number, number], label: string) => {
        const f16 = Uint16Array.from({ length: 64 * 64 * 4 }, (_, i) =>
          halfFloat.f32ToF16(rgba[i % 4] ?? 1),
        );
        return hostAssets
          .createTexture(
            { width: 64, height: 64, format: TEXTURE_FORMAT_RGBA16_FLOAT, usage: 6, label },
            new Uint8Array(f16.buffer),
          )
          .unwrap();
      };
      const opTex = makeUniformTex([0.15, 0.15, 0.15, 1], 'p5-op');
      const weakTrTex = makeUniformTex([0.01, 0.01, 0.01, 0.95], 'p5-weak-tr');
      const strongTrTex = makeUniformTex([0.65, 0.65, 0.65, 0.2], 'p5-strong-tr');
      let layerEnabled = true;
      let activeTrTex: TextureId = weakTrTex;

      host
        .installKernelFeature({
          name: 'stage235.p5.overlay',
          stage: 'before-post',
          before: ['kernel.temporalUpscaler'],
          enabled: true,
          install(b, targets) {
            if (!layerEnabled) return ok(undefined);
            const tr = b
              .importTexture('p5-tr', { format: 'rgba16float' }, () => activeTrTex)
              .unwrap();
            const op = b.importTexture('p5-op', { format: 'rgba16float' }, () => opTex).unwrap();
            targets.setExtra?.(TEMPORAL_UPSCALER_SEPARATE_TRANSLUCENCY_EXTRA_KEY, tr);
            targets.setExtra?.(TEMPORAL_UPSCALER_SEPARATE_OPAQUE_COLOR_EXTRA_KEY, op);
            return ok(undefined);
          },
        })
        .unwrap();

      const bg = assets.create(createBoxGeometry(8, 8, 0.2).unwrap()).unwrap();
      const slat = assets.create(createBoxGeometry(0.14, 4.0, 0.1).unwrap()).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, -2]) } },
          { component: MeshFilter, data: { assetHandle: bg } },
          {
            component: MeshRenderer,
            data: {
              materials: [assets.create(Materials.unlit([0.004, 0.004, 0.005, 1])).unwrap()],
            },
          },
        )
        .unwrap();
      const slatEnt = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0.072, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: slat } },
          {
            component: MeshRenderer,
            data: {
              materials: [
                assets
                  .create(
                    Materials.surface({
                      shadingModel: 'two-sided-foliage',
                      baseColor: [0.9, 0.9, 0.9, 1],
                      roughness: 0.8,
                    }),
                  )
                  .unwrap(),
              ],
            },
          },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0, 0, -1]),
            color: new Float32Array([1, 1, 1]),
            intensity: 6.28,
          },
        })
        .unwrap();
      const camEnt = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 4]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 4], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
            },
          },
        )
        .unwrap();
      propagateTransforms(world);

      // 1. Threshold = 0 (7-bit coverage, 0.6 quadratic attenuation STILL active, no trans bit):
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      const gZero = await captureHostGrid(native, requireRecorder(recorder), () => {
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      });
      const tZero = mustVal(
        traceSinglePixelOnGrid(gZero, undefined, 1, 'primary', 15, 16).stage235,
      );
      expect(temporalUpscaler.inspectThinGeometry().coverageBitWidth).toBe(7);
      expect(tZero.updatedHistoryCoverageRawByte).toBe(254);
      expect(tZero.historyRelaxationWeight).toBeCloseTo(60 / 127, 3);
      expect(tZero.hadTranslucencyBit).toBe(false);

      // 2. Dynamic cross-frame switch on SAME view: 0 (7-bit) -> 0.6 (6-bit) -> 1.0 (6-bit) -> strong + line=0 (7-bit):
      temporalUpscaler.setThinGeometryTranslucencyRejectionThreshold(0.6);
      const gDef = await captureHostGrid(native, requireRecorder(recorder), () => {
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      });
      expect(gDef.thinParams?.prevUseTranslucencyBit).toBe(false);
      expect(gDef.thinParams?.useTranslucencyBit).toBe(true);
      const tDef = mustVal(traceSinglePixelOnGrid(gDef, undefined, 2, 'primary', 15, 16).stage235);
      expect(tDef.previousCoverageDecoded).toBeCloseTo(1.0, 5);
      expect(tDef.updatedHistoryCoverageRawByte).toBe(252);
      expect(tDef.historyRelaxationWeight).toBeCloseTo(60 / 127, 3);
      expect(tDef.hadTranslucencyBit).toBe(false);

      temporalUpscaler.setThinGeometryTranslucencyRejectionThreshold(1.0);
      const gOne = await captureHostGrid(native, requireRecorder(recorder), () => {
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      });
      const tOne = mustVal(traceSinglePixelOnGrid(gOne, undefined, 3, 'primary', 15, 16).stage235);
      expect(temporalUpscaler.inspectThinGeometry().coverageBitWidth).toBe(6);
      expect(tOne.updatedHistoryCoverageRawByte).toBe(252);
      expect(tOne.hadTranslucencyBit).toBe(false);

      activeTrTex = strongTrTex;
      temporalUpscaler.setThinGeometryTranslucencyRejectionThreshold(0.6);
      temporalUpscaler.setThinGeometryMinKeepLineContrast(0.0);
      const gStrongNoLine = await captureHostGrid(native, requireRecorder(recorder), () => {
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      });
      const tStrongNoLine = mustVal(
        traceSinglePixelOnGrid(gStrongNoLine, undefined, 4, 'primary', 16, 16).stage235,
      );
      expect(temporalUpscaler.inspectThinGeometry().coverageBitWidth).toBe(7);
      expect(tStrongNoLine.updatedHistoryCoverageRawByte).toBe(1);
      expect(tStrongNoLine.hadTranslucencyBit).toBe(true);
      expect(tStrongNoLine.highContrastLineBit).toBe(false);
      expect(tStrongNoLine.historyRelaxationWeight).toBe(0);

      // 3. Same-view separate-translucency layer removal and restoration keeps 6-bit layout stable:
      temporalUpscaler.setThinGeometryMinKeepLineContrast(0.3);
      layerEnabled = false;
      (
        host as unknown as { readonly renderer: { invalidateFeatureGraph(): void } }
      ).renderer.invalidateFeatureGraph();
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      const gNoLayer = await captureHostGrid(native, requireRecorder(recorder), () => {
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      });
      expect(gNoLayer.thinParams?.coverageBitWidth).toBe(6);
      const tNoLayer = mustVal(
        traceSinglePixelOnGrid(gNoLayer, undefined, 6, 'primary', 15, 16).stage235,
      );
      expect(tNoLayer.updatedHistoryCoverageRawByte).toBe(252);
      expect(tNoLayer.historyRelaxationWeight).toBeCloseTo(76 / 127, 3);

      // Missing-evidence honesty on real replayed grid (even when moireError is still present!):
      const strippedOnlyThin = mustVal(
        traceSinglePixelOnGrid({ ...gNoLayer, thinGeometry: null }, undefined, 6, 'primary', 17, 16)
          .stage235,
      );
      expect(strippedOnlyThin.historyRelaxationWeight).toBeNull();
      expect(strippedOnlyThin.isClusterHoleRegion).toBeNull();
      expect(strippedOnlyThin.provenance).toBe('missing');

      // 4. Moving thin slat velocity reprojection in stage235: (19, 16) -> previous (15, 16) = 252 while same-coord (19, 16) = 0:
      world.set(slatEnt, Transform, { pos: new Float32Array([0.64, 0, 0]) }).unwrap();
      propagateTransforms(world);
      const gMotion = await captureHostGrid(native, requireRecorder(recorder), () => {
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      });
      const tMotion19 = mustVal(
        traceSinglePixelOnGrid(gMotion, undefined, 7, 'primary', 19, 16).stage235,
      );
      const sameCoordPrev19 = Math.round(
        (gMotion.previousCoverage?.rgba[(16 * 32 + 19) * 4] ?? 0) * 255,
      );
      expect(sameCoordPrev19).toBe(0);
      expect(tMotion19.previousCoverageSamplePx).toEqual([15, 16]);
      expect(tMotion19.previousCoverageRawByte).toBe(252);

      // 5. Toggle off -> warm TemporalUpscaler frames -> toggle on: first re-enable frame MUST have thinParams.historyValid === false, second === true:
      temporalUpscaler.setThinGeometryDetection(false);
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      temporalUpscaler.setThinGeometryDetection(true);
      const gReEnable0 = await captureHostGrid(native, requireRecorder(recorder), () => {
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      });
      const gReEnable1 = await captureHostGrid(native, requireRecorder(recorder), () => {
        host.renderWorld(world, { width: 32, height: 32 }).unwrap();
      });
      expect(gReEnable0.params.historyValid).toBe(true);
      expect(gReEnable0.thinParams?.historyValid).toBe(false);
      expect(gReEnable1.thinParams?.historyValid).toBe(true);

      // 6. DRS (64x64 output, renderScale 0.75 -> 0.50 => input 48x48 -> 32x32) & aborted resize preserve coverageSlot:
      host.renderWorld(world, { width: 64, height: 64, renderScale: 0.75 }).unwrap();
      host.renderWorld(world, { width: 64, height: 64, renderScale: 0.75 }).unwrap();
      const pool = temporalUpscaler.getHistoryPool();
      const camKey = `camera:${Number(camEnt)}`;
      const covSlotBefore = pool.peek(`kernel.temporalUpscaler.${camKey}.coverage-history`, camKey);
      expect(covSlotBefore?.historyValid).toBe(true);
      expect(covSlotBefore?.width).toBe(64);

      const gDrs = await captureHostGrid(native, requireRecorder(recorder), () => {
        host.renderWorld(world, { width: 64, height: 64, renderScale: 0.5 }).unwrap();
      });
      expect(gDrs.thinParams?.historyValid).toBe(true);
      expect(gDrs.thinParams?.inputWidth).toBe(32);
      expect(gDrs.thinParams?.prevInputWidth).toBe(48);

      // Aborted 48x48 output resize batch leaves committed 64x64 coverageSlot intact:
      const committedCovRead = pool.peek(
        `kernel.temporalUpscaler.${camKey}.coverage-history`,
        camKey,
      )?.read;
      host.beginFrameBatch();
      host.renderWorld(world, { width: 48, height: 48, renderScale: 1.0 }).unwrap();
      host.abortFrameBatch();
      const afterAbortCov = pool.peek(`kernel.temporalUpscaler.${camKey}.coverage-history`, camKey);
      expect(afterAbortCov?.historyValid).toBe(true);
      expect(afterAbortCov?.width).toBe(64);
      expect(afterAbortCov?.read).toBe(committedCovRead);
    } finally {
      requireRecorder(recorder).dispose();
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });
});
