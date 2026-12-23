import {
  createOpaqueFogShaderCache,
  type KernelAssetApi,
  type KernelStandardGraphTopology,
  type KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { BufferId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';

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
    hdrFormat: 'rgba16float',
    outputFormat: 'rgba8unorm',
    headless: true,
    surfaceWidth: 640,
    surfaceHeight: 360,
    ...overrides,
  };
}

describe('UE 5.9 above-water SLW pass ordering topology', () => {
  it('runs above-water SLW before light-shaft-occlusion, sky/aerial, opaque fog, and clouds while keeping underwater SLW after clouds and transparents', () => {
    const opaqueFogShaders = createOpaqueFogShaderCache(createMockAssets());

    const makeFeatures = (): KernelRenderFeature<KernelStandardPipelineFrame>[] => [
      {
        name: 'kernel.tsr.opaque',
        stage: 'after-opaque',
        install(builder, t) {
          return builder.addRasterPass('tsr-measure-opaque', {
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

    for (const deferredPath of [false, true]) {
      const compiled = compileKernelRenderPipeline(
        createKernelStandardPipeline(
          makeBaseTopology({
            deferredPath,
            hasWaterSlw: true,
            hasOpaqueFog: true,
            hasTransparent: true,
            needOpaqueDepthSnapshot: true,
          }),
          { opaqueFogShaders },
        ),
        makeFeatures(),
        { surfaceSize: { width: 640, height: 360 } },
      );
      expect(compiled.ok ? 'ok' : compiled.error).toBe('ok');
      if (!compiled.ok) return;
      const names = compiled.value.inspect().passes.map((p) => p.name);
      const idx = (needle: string) => names.findIndex((n) => n.includes(needle));
      expect(idx('tsr-measure-opaque')).toBeGreaterThanOrEqual(0);
      expect(idx('water-slw-inner-color')).toBeGreaterThan(idx('tsr-measure-opaque'));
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
          needOpaqueDepthSnapshot: true,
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
