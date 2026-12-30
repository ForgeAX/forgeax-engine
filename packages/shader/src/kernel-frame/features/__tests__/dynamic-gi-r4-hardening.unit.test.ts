import { describe, expect, it } from 'vitest';
import { RENDER_WGSL_ASSETS } from '../../../render-wgsl-assets.js';
import { preprocessWgsl } from '../../../wgsl-slice-helpers.js';
import { installOptionalDynamicGiSecondaryRefl } from '../../feature-keys.js';
import type {
  BindingSetBuilder,
  KernelAssetApi,
  KernelBufferDesc,
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
  KernelTextureDesc,
} from '../../kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '../../kernel-primitives.js';
import { TemporalHistoryPool } from '../../temporal-history.js';
import type { KernelStandardPipelineFrame } from '../../types.js';
import { buildDynamicGiCustomHitShadeWgsl } from '../dynamic-gi-custom-hit.js';
import { createDynamicGiKernelFeature } from '../dynamic-gi-feature.js';
import type {
  DynamicGiSecondaryReflInstaller,
  DynamicGiTranslucencyRcReflInstaller,
} from '../dynamic-gi-secondary-reflections.js';

interface RecordedPass {
  readonly kind: 'compute' | 'raster';
  readonly name: string;
  readonly when?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
  readonly textureReads?: readonly unknown[] | undefined;
  readonly prepare?: ((frame: KernelStandardPipelineFrame, res: unknown) => void) | undefined;
}

function createTrackingAssets() {
  let nextTex = 10;
  let nextBuf = 100;
  let nextProg = 1000;
  let nextSamp = 2000;
  const createdTexDescs = new Map<number, KernelTextureDesc>();
  const createdBufDescs = new Map<number, KernelBufferDesc>();
  const destroyedTexIds = new Set<number>();
  const api = {
    createTexture: (desc: KernelTextureDesc) => {
      const id = nextTex++;
      createdTexDescs.set(id, desc);
      return ok(id as TextureId);
    },
    destroyTexture: (id: TextureId) => {
      destroyedTexIds.add(id as number);
      return ok(undefined);
    },
    createBuffer: (desc: KernelBufferDesc) => {
      const id = nextBuf++;
      createdBufDescs.set(id, desc);
      return ok(id as BufferId);
    },
    destroyBuffer: () => ok(undefined),
    writeBuffer: () => ok(undefined),
    registerShaderProgram: () => ok(nextProg++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createSampler: () => ok(nextSamp++ as SamplerId),
    destroySampler: () => ok(undefined),
  } as unknown as KernelAssetApi;
  return { api, createdTexDescs, createdBufDescs, destroyedTexIds };
}

function createRecordingGraphBuilder() {
  let nextHandle = 1;
  const passes: RecordedPass[] = [];
  const importedTextures = new Map<string, (frame: KernelStandardPipelineFrame) => TextureId>();
  const importedBuffers = new Map<string, (frame: KernelStandardPipelineFrame) => BufferId>();
  const builder = {
    createTexture: (name: string, desc: { readonly format: string }) =>
      ok({
        kind: 'graph-texture',
        id: nextHandle++,
        name,
        origin: 'transient',
        format: desc.format,
      } as KernelGraphTextureHandle),
    importTexture: (
      name: string,
      desc: { readonly format: string },
      resolve: (frame: KernelStandardPipelineFrame) => TextureId,
    ) => {
      importedTextures.set(name, resolve);
      return ok({
        kind: 'graph-texture',
        id: nextHandle++,
        name,
        origin: 'imported',
        format: desc.format,
      } as KernelGraphTextureHandle);
    },
    importBuffer: (name: string, resolve: (frame: KernelStandardPipelineFrame) => BufferId) => {
      importedBuffers.set(name, resolve);
      return ok({
        kind: 'graph-buffer',
        id: nextHandle++,
        name,
      } as KernelGraphBufferHandle);
    },
    view: (
      texture: KernelGraphTextureHandle,
      sub: { readonly baseMipLevel?: number; readonly mipLevelCount?: number },
    ): KernelGraphTextureViewHandle =>
      ({
        kind: 'graph-texture-view',
        texture,
        baseMipLevel: sub.baseMipLevel ?? 0,
        ...(sub.mipLevelCount === undefined ? {} : { mipLevelCount: sub.mipLevelCount }),
        baseArrayLayer: 0,
        aspect: 'all',
      }) as KernelGraphTextureViewHandle,
    addComputePass: (
      name: string,
      desc: {
        readonly when?: (frame: KernelStandardPipelineFrame) => boolean;
        readonly textureReads?: readonly unknown[];
        readonly prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
      },
    ) => {
      passes.push({
        kind: 'compute',
        name,
        when: desc.when,
        textureReads: desc.textureReads,
        prepare: desc.prepare,
      });
      return ok(undefined);
    },
    addRasterPass: (
      name: string,
      desc: {
        readonly when?: (frame: KernelStandardPipelineFrame) => boolean;
        readonly reads?: readonly unknown[];
        readonly prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
      },
    ) => {
      passes.push({
        kind: 'raster',
        name,
        when: desc.when,
        textureReads: desc.reads,
        prepare: desc.prepare,
      });
      return ok(undefined);
    },
    addCopyTexturePass: (
      name: string,
      desc: {
        readonly when?: (frame: KernelStandardPipelineFrame) => boolean;
      },
    ) => {
      passes.push({
        kind: 'raster',
        name,
        when: desc.when,
      });
      return ok(undefined);
    },
  } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  return { builder, passes, importedTextures, importedBuffers };
}

function makeTargets(extraCloudShadow?: KernelGraphTextureHandle) {
  const mkTex = (id: number, name: string, format: GPUTextureFormat = 'rgba16float') =>
    ({
      kind: 'graph-texture',
      id,
      name,
      origin: 'transient',
      format,
    }) as KernelGraphTextureHandle;
  const extras: Record<string, KernelGraphTextureHandle> = {
    gbufNormal: mkTex(2, 'gbufNormal'),
    gbufDiffuse: mkTex(3, 'gbufDiffuse', 'rgba8unorm'),
    gbufMetalRough: mkTex(4, 'gbufMetalRough', 'rgba8unorm'),
    ...(extraCloudShadow !== undefined ? { 'kernel.cloud.shadow-map': extraCloudShadow } : {}),
  };
  const extraMeta: Record<string, unknown> = {};
  const targets = {
    sceneColor: mkTex(1, 'sceneColor'),
    currentColor: mkTex(1, 'sceneColor'),
    sceneDepth: mkTex(5, 'sceneDepth', 'depth32float'),
    outputTarget: mkTex(6, 'outputTarget', 'rgba8unorm'),
    extras,
    extraMeta,
    setExtra: (k: string, h: KernelGraphTextureHandle) => {
      extras[k] = h;
    },
    setExtraMeta: (k: string, v: unknown) => {
      extraMeta[k] = v;
    },
    setExtraBuffer: () => {},
    setCurrentColor: () => {},
  } as unknown as KernelPipelineTargets;
  return { targets, extras, extraMeta, sceneDepth: targets.sceneDepth as KernelGraphTextureHandle };
}

function makeFrame(overrides?: {
  readonly viewHistoryKey?: string | undefined;
  readonly viewRole?: string | undefined;
  readonly skipTemporal?: boolean | undefined;
  readonly hasTransparent?: boolean | undefined;
  readonly volumetricFogMaxDist?: number | undefined;
  readonly cloudShadowTexId?: TextureId | undefined;
}): KernelStandardPipelineFrame {
  const eye = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  return {
    width: 320,
    height: 180,
    camera: {
      position: [0, 2, 5],
      view: eye,
      viewProj: eye,
      unjitteredViewProj: eye,
      near: 0.1,
      far: 500,
      ...(overrides?.viewHistoryKey !== undefined
        ? { viewHistoryKey: overrides.viewHistoryKey }
        : {}),
      ...(overrides?.viewRole !== undefined ? { viewRole: overrides.viewRole } : {}),
      ...(overrides?.skipTemporal !== undefined ? { skipTemporal: overrides.skipTemporal } : {}),
    },
    lights: [],
    fallbackLightDir: [0, 1, 0],
    fallbackLightColorIntensity: [1, 1, 1, 1],
    defaultWhiteTexture: 901 as TextureId,
    defaultEnvCubeTexture: 902 as TextureId,
    preExposure: 1.0,
    hasTransparent: overrides?.hasTransparent ?? false,
    volumetricFogMaxDist: overrides?.volumetricFogMaxDist ?? 0,
    ...(overrides?.cloudShadowTexId !== undefined
      ? {
          cloudShadow: {
            texture: overrides.cloudShadowTexId,
            origin: [0, 500, 0],
            right: [1, 0, 0],
            up: [0, 0, -1],
            directionToLight: [0, 1, 0],
            extentMeters: 40000,
            depthMeters: 16000,
            strength: 0.8,
          },
        }
      : {}),
  } as unknown as KernelStandardPipelineFrame;
}

function makeStubPrepareRes() {
  const boundSlots = new Map<number, string>();
  const uniformWrites: Uint8Array[] = [];
  const bg = {
    bindUniformSlice: (slot: number) => boundSlots.set(slot, 'ubo'),
    bindBuffer: (slot: number, id: number) => boundSlots.set(slot, `buf:${id}`),
    bindSampler: (slot: number, id: number) => boundSlots.set(slot, `samp:${id}`),
    bindTexture: (slot: number, id: number) => boundSlots.set(slot, `tex:${id}`),
    bindTextureView: (slot: number, id: number) => boundSlots.set(slot, `texView:${id}`),
    bindSceneScMeshCards: (slot: number) => boundSlots.set(slot, 'scMeshCards'),
    bindSceneScCards: (slot: number) => boundSlots.set(slot, 'scCards'),
    bindSceneScPageTable: (slot: number) => boundSlots.set(slot, 'scPageTable'),
    bindSceneScDepthAtlas: (slot: number) => boundSlots.set(slot, 'scDepth'),
    bindSceneScFinalAtlas: (slot: number) => boundSlots.set(slot, 'scFinal'),
    bindSceneScIndirectAtlas: (slot: number) => boundSlots.set(slot, 'scIndirect'),
    bindSceneScFeedbackRaw: (slot: number) => boundSlots.set(slot, 'scFeedback'),
    bindSceneFarFieldTlas: (slot: number) => boundSlots.set(slot, 'ffTlas'),
    bindSceneFarFieldRtInstances: (slot: number) => boundSlots.set(slot, 'ffInst'),
    finish: () => 1 as BindingSetId,
  } as unknown as BindingSetBuilder;
  const res = {
    beginBindingSet: () => bg,
    writeUniform: (bytes: Uint8Array) => {
      uniformWrites.push(new Uint8Array(bytes));
      return { offset: 0, length: bytes.byteLength };
    },
    bindTexture: (_b: BindingSetBuilder, slot: number, h: { readonly name?: string }) =>
      boundSlots.set(slot, `graphTex:${h.name ?? 'view'}`),
    bindSceneTlas: (_b: BindingSetBuilder, slot: number) => boundSlots.set(slot, 'tlas'),
    bindSceneRtInstances: (_b: BindingSetBuilder, slot: number) => boundSlots.set(slot, 'rtInst'),
    bindSceneRtTriangles: (_b: BindingSetBuilder, slot: number) => boundSlots.set(slot, 'rtTri'),
    bindSceneRtTexTable: (_b: BindingSetBuilder, slot: number) => boundSlots.set(slot, 'rtTex'),
    bindSceneLights: (_b: BindingSetBuilder, slot: number) => boundSlots.set(slot, 'lights'),
    bindSceneLightTree: (_b: BindingSetBuilder, slot: number) => boundSlots.set(slot, 'lightTree'),
  };
  return { res, boundSlots, uniformWrites };
}

describe('DynamicGi HWRT R4 Hardening (TS-C02, C05, H01, H14, M04, M05, H10, Contract B, L-01)', () => {
  it('C02 & H01: single-camera ECS view adopts primary RC+TV with zero duplicate leak and uses 1-mip opaque SP RC vs 3-mip TV/IF RC', () => {
    const { api, createdTexDescs, createdBufDescs } = createTrackingAssets();
    const historyPool = new TemporalHistoryPool(api);
    const handle = createDynamicGiKernelFeature(api, {
      name: 'dynamic-gi',
      historyPool,
      mode: 'screen-probe',
      reflectionsEnabled: true,
      rcProbeResolution: 16,
    }).unwrap();

    const { builder, importedTextures, importedBuffers } = createRecordingGraphBuilder();
    const { targets } = makeTargets();
    expect(handle.feature.install(builder, targets).ok).toBe(true);

    const countLabels = (map: Map<number, { readonly label?: string }>, suffix: string) =>
      [...map.values()].filter((d) => d.label?.endsWith(suffix) === true).length;

    // Initial creation: 1 opaque RC (`dynamic-gi.rc-ubo`), 1 TV (`dynamic-gi.tv-ubo`);
    // dedicated TV RC is lazily allocated on the first active translucent/fog frame (R5-P0-09).
    expect(countLabels(createdBufDescs, '.rc-ubo')).toBe(1);
    expect(countLabels(createdBufDescs, '.tv-ubo')).toBe(1);

    // Opaque ScreenProbe RC uses 1-mip finalRad (border=1); TV dedicated RC is not allocated yet.
    const opaqueFinalRad = [...createdTexDescs.values()].find(
      (d) => d.label === 'dynamic-gi.rc-final-rad',
    );
    expect(opaqueFinalRad?.mipLevelCount).toBe(1);
    expect(
      [...createdTexDescs.values()].find((d) => d.label?.endsWith('.tv-rc.rc-final-rad')),
    ).toBeUndefined();

    // Simulate a single-camera ECS frame (`viewHistoryKey = 'camera:42'`) resolving ALL imported resources.
    const ecsFrame1 = makeFrame({ viewHistoryKey: 'camera:42', hasTransparent: true });
    for (const resolve of importedTextures.values()) resolve(ecsFrame1);
    for (const resolve of importedBuffers.values()) resolve(ecsFrame1);

    // Lazy dedicated TV RC allocates on the first active translucent frame (3-mip finalRad),
    // with ZERO duplicate opaque RC or TV allocations (`'camera:42'` adopted primary RC + TV directly).
    expect(countLabels(createdBufDescs, '.rc-ubo')).toBe(2);
    expect(countLabels(createdBufDescs, '.tv-ubo')).toBe(1);
    const tvFinalRad = [...createdTexDescs.values()].find((d) =>
      d.label?.endsWith('.tv-rc.rc-final-rad'),
    );
    expect(tvFinalRad?.mipLevelCount).toBe(3);

    // Capture view must NOT allocate a secondary RC/TV either.
    const captureFrame = makeFrame({
      viewHistoryKey: 'planar:99',
      viewRole: 'planar-reflection',
      skipTemporal: true,
    });
    for (const resolve of importedTextures.values()) resolve(captureFrame);
    for (const resolve of importedBuffers.values()) resolve(captureFrame);
    expect(countLabels(createdBufDescs, '.rc-ubo')).toBe(2);
    expect(countLabels(createdBufDescs, '.tv-ubo')).toBe(1);

    // Switching mode to 'irradiance-field' reallocates opaque finalRad cleanly to 3 mips.
    handle.setParams({ mode: 'irradiance-field' });
    const ecsFrame2 = makeFrame({ viewHistoryKey: 'camera:42' });
    for (const resolve of importedTextures.values()) resolve(ecsFrame2);
    const allOpaqueFinalRads = [...createdTexDescs.values()].filter(
      (d) => d.label === 'dynamic-gi.rc-final-rad',
    );
    expect(allOpaqueFinalRads.length).toBe(2);
    expect(allOpaqueFinalRads[1]?.mipLevelCount).toBe(3);

    handle.dispose();
    historyPool.dispose();
  });

  it('C05, H14, M04, M05 & frontLayerReflectionsAllowed: gates capture views, SLW denoising, translucency-rc-mark, and Frame-1 rcAtlas2d', () => {
    const { api } = createTrackingAssets();
    const historyPool = new TemporalHistoryPool(api);
    const handle = createDynamicGiKernelFeature(api, {
      name: 'dynamic-gi',
      historyPool,
      mode: 'screen-probe',
      reflectionsEnabled: true,
      reflectionsDownsampleFactor: 2,
      secondaryReflectionsAllowed: true,
      frontLayerReflectionsAllowed: false,
      reflFrontLayerEnable: true,
      farFieldEnabled: false,
    }).unwrap();

    const { builder, passes, importedTextures } = createRecordingGraphBuilder();
    const { targets, extraMeta, sceneDepth } = makeTargets();
    expect(handle.feature.install(builder, targets).ok).toBe(true);

    // Install SLW, Front-Layer, and Translucency RC Reflection sub-pipelines via published installers.
    const secInstaller =
      extraMeta.dynamicGiSecondaryReflInstaller as DynamicGiSecondaryReflInstaller;
    const rcReflInstaller =
      extraMeta.dynamicGiTranslucencyRcReflInstaller as DynamicGiTranslucencyRcReflInstaller;
    expect(secInstaller(builder, 'slw', sceneDepth, [2500, 2600]).ok).toBe(true);
    expect(secInstaller(builder, 'front-layer', sceneDepth, [3000, 3500]).ok).toBe(true);
    expect(rcReflInstaller(builder).ok).toBe(true);

    const mainFrame = makeFrame({ viewHistoryKey: 'camera:1', hasTransparent: true });
    const volFogOnlyFrame = makeFrame({
      viewHistoryKey: 'camera:1',
      hasTransparent: false,
      volumetricFogMaxDist: 80,
    });
    const captureFrame = makeFrame({
      viewHistoryKey: 'planar:1',
      viewRole: 'planar-reflection',
      skipTemporal: true,
      hasTransparent: true,
    });

    // C05: HZB, HZB-upper, and SLW secondary passes skip on capture views.
    const byName = (n: string) => passes.find((p) => p.name === n);
    expect(byName('dynamic-gi.hzb')?.when?.(mainFrame)).toBe(true);
    expect(byName('dynamic-gi.hzb')?.when?.(captureFrame)).toBe(false);
    expect(byName('dynamic-gi.hzb-upper')?.when?.(mainFrame)).toBe(true);
    expect(byName('dynamic-gi.hzb-upper')?.when?.(captureFrame)).toBe(false);
    expect(byName('dynamic-gi.slw.refl-trace-hwrt')?.when?.(mainFrame)).toBe(true);
    expect(byName('dynamic-gi.slw.refl-trace-hwrt')?.when?.(captureFrame)).toBe(false);

    // C05: composite writes a fresh passthrough UBO when hzb is skipped on capture views.
    const compPass = byName('dynamic-gi.composite');
    const compPrep = makeStubPrepareRes();
    compPass?.prepare?.(captureFrame, compPrep.res);
    expect(compPrep.uniformWrites.length).toBe(1);

    // frontLayerReflectionsAllowed=false blocks front-layer even with reflFrontLayerEnable=true.
    expect(byName('dynamic-gi.front-layer.refl-trace-hwrt')?.when?.(mainFrame)).toBe(false);
    handle.setParams({ frontLayerReflectionsAllowed: true });
    expect(byName('dynamic-gi.front-layer.refl-trace-hwrt')?.when?.(mainFrame)).toBe(true);
    expect(byName('dynamic-gi.front-layer.refl-trace-hwrt')?.when?.(captureFrame)).toBe(false);

    // M04: SLW omits temporal/spatial denoise passes even at reflectionsDownsampleFactor = 2,
    // while front-layer keeps them.
    expect(byName('dynamic-gi.slw.refl-denoise')).toBeUndefined();
    expect(byName('dynamic-gi.slw.refl-spatial')).toBeUndefined();
    expect(byName('dynamic-gi.front-layer.refl-denoise')).toBeDefined();

    // Far-Field reflection passes are skipped when farFieldEnabled = false.
    expect(byName('dynamic-gi.refl-ff-clear')?.when?.(mainFrame)).toBe(false);
    expect(byName('dynamic-gi.refl-ff-setup-indirect')?.when?.(mainFrame)).toBe(false);
    expect(byName('dynamic-gi.refl-trace-far-field')?.when?.(mainFrame)).toBe(false);

    // M05: translucency-rc-mark runs ONLY when frame.hasTransparent === true (not VolFog-only).
    expect(byName('dynamic-gi.translucency-rc-mark')?.when?.(volFogOnlyFrame)).toBe(false);
    expect(byName('dynamic-gi.translucency-rc-mark')?.when?.(mainFrame)).toBe(true);

    // H14: getRcAtlasTexture allocates a real rcAtlas2d on Frame 1 for BOTH primary and secondary views.
    const resolveRcAtlas = importedTextures.get('dynamic-gi.translucency-rc-atlas');
    expect(resolveRcAtlas).toBeDefined();
    const primaryAtlasId = resolveRcAtlas?.(mainFrame);
    const secondViewFrame = makeFrame({ viewHistoryKey: 'camera:2', hasTransparent: true });
    const secondaryAtlasId = resolveRcAtlas?.(secondViewFrame);
    expect(primaryAtlasId).toBeGreaterThan(0);
    expect(secondaryAtlasId).toBeGreaterThan(0);
    expect(secondaryAtlasId).not.toBe(primaryAtlasId);

    // L-01: published live spDownsampleFactor tracks runtime changes.
    const getSpDs = extraMeta.dynamicGiSpDownsampleFactor as () => number;
    expect(getSpDs()).toBe(16);
    handle.setParams({ spDownsampleFactor: 32 });
    expect(getSpDs()).toBe(32);
    handle.setParams({ spDownsampleFactor: 8 });
    expect(getSpDs()).toBe(8);

    handle.dispose();
    historyPool.dispose();
  });

  it('Contract B & H10: binds t_cloud_shadow at sp-trace-hwrt@38, rc-trace@35, tv-trace-hwrt@35 with graph read edge', () => {
    const { api } = createTrackingAssets();
    const historyPool = new TemporalHistoryPool(api);
    const handle = createDynamicGiKernelFeature(api, {
      name: 'dynamic-gi',
      historyPool,
      mode: 'screen-probe',
      reflectionsEnabled: true,
    }).unwrap();

    // Without atmosphere-sky or cloud shadow extra, DynamicGi imports its own cloud-shadow-map graph edge.
    const { builder, passes, importedTextures } = createRecordingGraphBuilder();
    const { targets } = makeTargets();
    expect(handle.feature.install(builder, targets).ok).toBe(true);
    expect(importedTextures.has('dynamic-gi.cloud-shadow-map')).toBe(true);

    const frameWithCloud = makeFrame({
      viewHistoryKey: 'camera:1',
      hasTransparent: true,
      cloudShadowTexId: 777 as TextureId,
    });
    const frameWithoutCloud = makeFrame({ viewHistoryKey: 'camera:1', hasTransparent: true });

    const spTrace = passes.find((p) => p.name === 'dynamic-gi.sp-trace-hwrt');
    const rcTrace = passes.find((p) => p.name === 'dynamic-gi.rc-trace');
    const tvTrace = passes.find((p) => p.name === 'dynamic-gi.tv-trace-hwrt');

    for (const [pass, slot] of [
      [spTrace, 38],
      [rcTrace, 35],
      [tvTrace, 35],
    ] as const) {
      expect(pass).toBeDefined();
      const hasCloudRead = (pass?.textureReads ?? []).some(
        (t) => (t as { readonly name?: string }).name === 'dynamic-gi.cloud-shadow-map',
      );
      expect(hasCloudRead).toBe(true);

      const withCloud = makeStubPrepareRes();
      pass?.prepare?.(frameWithCloud, withCloud.res);
      expect(withCloud.boundSlots.get(slot)).toBe('texView:777');

      const withoutCloud = makeStubPrepareRes();
      pass?.prepare?.(frameWithoutCloud, withoutCloud.res);
      expect(withoutCloud.boundSlots.get(slot)).toBe('texView:901');
    }

    handle.dispose();
    historyPool.dispose();
  });

  it('aligns dynamic-gi-custom-hit ClearCoat/H-09 clamp and validates viewport-output-vis L-01 via Naga', async () => {
    const shadeRefl = buildDynamicGiCustomHitShadeWgsl('refl');
    const shadeRc = buildDynamicGiCustomHitShadeWgsl('rc');
    expect(shadeRefl).toContain(
      'let hit_rough = select(surf.roughness, cc_val.y, cc_val.x > 0.001);',
    );
    expect(shadeRefl).not.toContain('cc_val.x > 0.5');
    expect(shadeRc).toContain(
      'let max_rc_ray = min(20.0 * one_over_pre_exp * cached_pre_exp, 65000.0);',
    );

    const visRaw = RENDER_WGSL_ASSETS['viewport-output/viewport-output-vis'];
    expect(visRaw).toContain(
      'let sp_ds_f = select(16.0, u_vis.cam_z_pad.z, u_vis.cam_z_pad.z > 0.5);',
    );
    expect(visRaw).toContain('let grid_w = max(1, (scene_dims.x + sp_ds - 1) / sp_ds);');
    expect(visRaw).not.toContain('(scene_dims.x + 15) / 16');

    const visWgsl = preprocessWgsl(visRaw);
    const { parse, validate } = await import('../../../../../shader-compiler/src/naga/index');
    const parsed = await parse(visWgsl);
    expect(parsed.ok, parsed.ok ? '' : parsed.error.message).toBe(true);
    const validated = await validate(parsed.unwrap());
    expect(validated.ok, validated.ok ? '' : validated.error.message).toBe(true);
    if (validated.ok) validated.unwrap().free();
  }, 30_000);

  it('publishes dynamicGiFrontLayerReflectionsActive and skips unused front-layer history allocation when disabled', () => {
    const { api, createdTexDescs } = createTrackingAssets();
    const historyPool = new TemporalHistoryPool(api);
    const handle = createDynamicGiKernelFeature(api, {
      name: 'dynamic-gi',
      historyPool,
      mode: 'screen-probe',
      reflectionsEnabled: true,
      secondaryReflectionsAllowed: true,
      frontLayerReflectionsAllowed: false,
      reflFrontLayerEnable: false,
    }).unwrap();

    const { builder, importedTextures } = createRecordingGraphBuilder();
    const { targets, extraMeta, sceneDepth } = makeTargets();
    expect(handle.feature.install(builder, targets).ok).toBe(true);

    const flRes = installOptionalDynamicGiSecondaryRefl(
      builder,
      targets,
      true,
      'front-layer',
      sceneDepth,
      [2551, 5000],
    );
    expect(flRes.ok).toBe(true);

    const isFrontActive = extraMeta.dynamicGiFrontLayerReflectionsActive as
      | (() => boolean)
      | undefined;
    expect(isFrontActive).toBeDefined();
    expect(isFrontActive?.()).toBe(false);

    const mainFrame = makeFrame({ viewHistoryKey: 'camera:1', hasTransparent: true });
    const texBefore = createdTexDescs.size;
    // Disabled front-layer must resolve to 1x1 dummy textures instead of allocating 1080p history VRAM.
    const flHistRead = importedTextures.get('dynamic-gi.front-layer.refl-history-read');
    const flNormalRead = importedTextures.get('dynamic-gi.front-layer.normal-rough-history-read');
    expect(flHistRead).toBeDefined();
    expect(flNormalRead).toBeDefined();
    const dummyHistId = flHistRead?.(mainFrame);
    const dummyNormalId = flNormalRead?.(mainFrame);
    expect(createdTexDescs.size).toBe(texBefore);

    // Enabling both frontLayerReflectionsAllowed and reflFrontLayerEnable activates front-layer and allocates history.
    handle.setParams({ frontLayerReflectionsAllowed: true, reflFrontLayerEnable: true });
    expect(isFrontActive?.()).toBe(true);
    const realHistId = flHistRead?.(mainFrame);
    const realNormalId = flNormalRead?.(mainFrame);
    expect(realHistId).not.toBe(dummyHistId);
    expect(realNormalId).not.toBe(dummyNormalId);
    expect(createdTexDescs.size).toBeGreaterThan(texBefore);

    // Disabling reflectionsEnabled clears dynamicGiFrontLayerReflectionsActive dynamically.
    handle.setParams({ reflectionsEnabled: false });
    expect(isFrontActive?.()).toBe(false);

    handle.dispose();
    historyPool.dispose();
  });
});
