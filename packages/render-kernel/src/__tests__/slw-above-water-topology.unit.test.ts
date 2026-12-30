import { createOpaqueFogShaderCache } from '@forgeax/engine-shader/feature-atmosphere-sky';
import {
  type KernelStandardGraphTopology,
  type KernelStandardPipelineFrame,
  TemporalHistoryPool,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { cloudCaps, volumeLayer } from '../../../render/src/cloud/__tests__/volume.fixture.js';
import { createCloudKernelFeature } from '../../../render/src/cloud/kernel-feature.js';
import type { KernelAssetApi } from '../contract';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import { mountRenderPluginsSync, RenderPluginSlotRegistry } from '../graph/render-plugin-host.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { BufferId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';

function createMockAssets(): KernelAssetApi {
  let nextId = 1;
  return {
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => {},
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => {},
    writeTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as BufferId),
    destroyBuffer: () => {},
    writeBuffer: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => {},
  } as unknown as KernelAssetApi;
}

function makeBaseTopology(
  overrides: Partial<KernelStandardGraphTopology> = {},
): KernelStandardGraphTopology {
  return {
    supportsScene4Bgl: true,
    supportsCompute: true,
    hasShadowLight: false,
    shadowAtlasDim: 0,
    hasSkybox: false,
    hasTransparent: false,
    bloomEnabled: false,
    fxaaEnabled: false,
    hasDebugLines: false,
    hasUiOverlay: false,
    hasReadback: false,
    hdrFormat: 'rgba16float',
    outputFormat: 'rgba8unorm',
    headless: true,
    surfaceWidth: 640,
    surfaceHeight: 360,
    ...overrides,
  };
}

describe('Single Layer Water pass ordering', () => {
  it.each([
    [false, false, true, 1],
    [false, true, true, 1],
    [true, true, true, 1],
    [true, false, true, 1],
    [false, true, false, 1],
    [false, true, true, 4],
    [false, true, false, 4],
  ] as const)('submerged=%s near water=%s VRT=%s samples=%s', (waterUnderwater, waterPossiblyIntersecting, vrt, sampleCount) => {
    const assets = createMockAssets();
    const pool = new TemporalHistoryPool(assets);
    const cloud = createCloudKernelFeature(assets, {
      historyPool: pool,
      capabilities: cloudCaps,
    }).unwrap();
    try {
      cloud.setLayer(volumeLayer({}, { mode: 0, volumetricRenderTarget: vrt })).unwrap();
      const info = compileKernelRenderPipeline(
        createKernelStandardPipeline(
          makeBaseTopology({
            hasWaterSlw: true,
            hasOpaqueDepthSnapshot: true,
            sampleCount,
            ...(sampleCount === 4
              ? { prepassMode: 'msaa-native', needsMsaaDepthResolve: true }
              : {}),
            waterUnderwater,
            waterPossiblyIntersecting,
          }),
        ),
        [{ ...cloud.feature, enabled: true }],
        { surfaceSize: { width: 640, height: 360 } },
      )
        .unwrap()
        .inspect();
      const names = info.passes.map((p) => p.name);
      const water = names.indexOf('water-slw-inner-color');
      const main = names.indexOf(vrt ? 'cloud-layer-resolve' : 'cloud-layer-trace');
      const refraction = names.indexOf('cloud-layer-refraction');
      expect(water).toBeGreaterThanOrEqual(0);
      expect(main).toBeGreaterThanOrEqual(0);
      expect(main < water).toBe(waterUnderwater);
      expect(names.filter((s) => s === 'cloud-layer-trace')).toHaveLength(1);
      expect(names.filter((s) => s === 'cloud-layer-transport')).toHaveLength(vrt ? 1 : 0);
      if (vrt) expect(names.indexOf('cloud-layer-transport')).toBeLessThan(water);
      expect(refraction >= 0).toBe(vrt && waterPossiblyIntersecting && !waterUnderwater);
      if (refraction >= 0) {
        expect(refraction).toBeGreaterThan(names.indexOf('cloud-layer-transport'));
        expect(refraction).toBeLessThan(water);
        expect(info.passes[refraction]?.colorAttachments?.[0]?.target).toBe('water-slw-backdrop');
        if (sampleCount === 4) {
          expect(info.passes[main]?.colorAttachments?.[0]?.target).toBe('standard-hdr-msaa');
        }
      }
      if (!vrt) {
        expect(
          info.dependencies.some(
            (d) =>
              d.fromPass ===
                (sampleCount === 4 ? 'water-slw-depth-resolve' : 'water-slw-inner-color') &&
              d.toPass === 'cloud-layer-trace' &&
              d.resource.includes('depth'),
          ),
        ).toBe(true);
        if (sampleCount === 4)
          expect(names.indexOf('water-slw-depth-resolve')).toBeGreaterThan(water);
      }
    } finally {
      cloud.dispose();
      pool.dispose();
    }
  });

  it('runs above-water SLW before light-shaft-occlusion, sky/aerial, opaque fog, and clouds while keeping underwater SLW after clouds and transparents', () => {
    const opaqueFogShaders = createOpaqueFogShaderCache(createMockAssets());

    const makeFeatures = (): KernelRenderFeature<KernelStandardPipelineFrame>[] => [
      {
        name: 'kernel.temporalUpscaler.opaque',
        stage: 'after-opaque',
        install(builder, t) {
          return builder.addRasterPass('temporal-upscaler-measure-opaque', {
            colorAttachments: [{ target: t.sceneColor, loadOp: 'load', storeOp: 'store' }],
            encode() {},
          });
        },
      },
      {
        name: 'kernel.light-shaft-occlusion',
        stage: 'after-opaque',
        before: ['kernel.atmosphere-sky.aerial', 'kernel.opaque-fog'],
        install(builder, t) {
          return builder.addRasterPass('light-shaft-occlusion', {
            colorAttachments: [{ target: t.sceneColor, loadOp: 'load', storeOp: 'store' }],
            encode() {},
          });
        },
      },
      {
        name: 'kernel.atmosphere-sky.aerial',
        stage: 'after-opaque',
        after: ['kernel.light-shaft-occlusion'],
        before: ['kernel.volumetric-clouds'],
        install(builder, t) {
          return builder.addRasterPass('atmosphere-aerial-mock', {
            colorAttachments: [{ target: t.sceneColor, loadOp: 'load', storeOp: 'store' }],
            encode() {},
          });
        },
      },
      {
        name: 'kernel.volumetric-clouds',
        stage: 'after-opaque',
        install(builder, t) {
          return builder.addRasterPass('clouds-compose', {
            colorAttachments: [{ target: t.sceneColor, loadOp: 'load', storeOp: 'store' }],
            encode() {},
          });
        },
      },
    ];

    const slots = new RenderPluginSlotRegistry();
    mountRenderPluginsSync(slots, [deferredPipelinePlugin]);
    for (const deferredPath of [false, true]) {
      const compiled = compileKernelRenderPipeline(
        createKernelStandardPipeline(
          makeBaseTopology({
            deferredPath,
            hasWaterSlw: true,
            hasOpaqueFog: true,
            hasTransparent: true,
            hasOpaqueDepthSnapshot: true,
          }),
          { opaqueFogShaders, slots },
        ),
        makeFeatures(),
        { surfaceSize: { width: 640, height: 360 } },
      );
      expect(compiled.ok ? 'ok' : compiled.error).toBe('ok');
      if (!compiled.ok) return;
      const names = compiled.value.inspect().passes.map((p) => p.name);
      const idx = (needle: string) => names.findIndex((n) => n.includes(needle));
      expect(idx('temporal-upscaler-measure-opaque')).toBeGreaterThanOrEqual(0);
      expect(idx('water-slw-inner-color')).toBeGreaterThan(idx('temporal-upscaler-measure-opaque'));
      expect(idx('standard-opaque-depth-snapshot')).toBeLessThan(idx('water-slw-inner-color'));
      expect(idx('light-shaft-occlusion')).toBeGreaterThan(idx('water-slw-inner-color'));
      expect(idx('atmosphere-aerial-mock')).toBeGreaterThan(idx('light-shaft-occlusion'));
      expect(idx('analytic-fog')).toBeGreaterThan(idx('atmosphere-aerial-mock'));
      expect(idx('clouds-compose')).toBeGreaterThan(idx('analytic-fog'));
      expect(idx('standard-forward-transparent')).toBeGreaterThan(idx('clouds-compose'));
    }

    const underwater = compileKernelRenderPipeline(
      createKernelStandardPipeline(
        makeBaseTopology({
          hasWaterSlw: true,
          waterUnderwater: true,
          hasOpaqueFog: true,
          hasTransparent: true,
          hasOpaqueDepthSnapshot: true,
        }),
        { opaqueFogShaders },
      ),
      makeFeatures(),
      { surfaceSize: { width: 640, height: 360 } },
    );
    expect(underwater.ok ? 'ok' : underwater.error).toBe('ok');
    if (!underwater.ok) return;
    const uwNames = underwater.value.inspect().passes.map((p) => p.name);
    const uwIdx = (needle: string) => uwNames.findIndex((n) => n.includes(needle));
    expect(uwIdx('analytic-fog')).toBeLessThan(uwIdx('water-slw-inner-color'));
    expect(uwIdx('clouds-compose')).toBeLessThan(uwIdx('water-slw-inner-color'));
    expect(uwIdx('standard-forward-transparent')).toBeLessThan(uwIdx('water-slw-inner-color'));
  });
});
