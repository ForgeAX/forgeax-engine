import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import { describe, expect, it } from 'vitest';
import { inspectWaterRenderCapabilities, type WaterRenderCapabilityInput } from '../kernel-water';

function makeCaps(overrides: Partial<RhiCaps> = {}): RhiCaps {
  return {
    backendKind: 'webgpu',
    compute: true,
    timestampQuery: false,
    timestampPeriodNanoseconds: null,
    indirectDrawing: true,
    textureCompressionBc: false,
    textureCompressionEtc2: false,
    textureCompressionAstc: false,
    multiDrawIndirect: false,
    pushConstants: false,
    textureBindingArray: false,
    samplerAliasing: true,
    firstInstanceIndirect: true,
    storageBuffer: true,
    storageTexture: true,
    depthTextureLoad: true,
    rgba16floatRenderable: true,
    rgba32floatRenderable: true,
    rgba16floatStorage: true,
    ...overrides,
  };
}

function makeInspection(
  overrides: Partial<RhiCaps> = {},
  state: WaterRenderCapabilityInput['state'] = 'alive',
): WaterRenderCapabilityInput {
  return { state, capabilities: makeCaps(overrides) };
}

describe('Water hardware render capability tiers', () => {
  it('selects high tier when compute, storage, indirect drawing, depth load, and rgba32float are supported', () => {
    const caps = inspectWaterRenderCapabilities(makeInspection());
    expect(caps).toEqual({
      tier: 'high',
      ready: true,
      singleLayerOptics: true,
      waterInfoExecutionMode: 'compute',
      fluidExecutionMode: 'compute',
      waterSurfaceTiledClassification: false,
      waterSurfaceSsr: true,
      oceanFft: true,
      underwaterPostProcess: true,
    });
  });

  it('selects medium tier when compute storage is available without full high-tier extensions', () => {
    const caps = inspectWaterRenderCapabilities(
      makeInspection({ rgba32floatRenderable: false, depthTextureLoad: false }),
    );
    expect(caps.tier).toBe('medium');
    expect(caps.ready).toBe(true);
    expect(caps.waterInfoExecutionMode).toBe('compute');
    expect(caps.fluidExecutionMode).toBe('compute');
    expect(caps.oceanFft).toBe(true);
    expect(caps.waterSurfaceTiledClassification).toBe(false);
    expect(caps.waterSurfaceSsr).toBe(false);
  });

  it('selects low tier with raster execution fallback on WebGL2 devices without compute', () => {
    const caps = inspectWaterRenderCapabilities(
      makeInspection({
        backendKind: 'wgpu-webgl2',
        compute: false,
        storageBuffer: false,
        storageTexture: false,
        depthTextureLoad: false,
      }),
    );
    expect(caps.tier).toBe('low');
    expect(caps.ready).toBe(true);
    expect(caps.singleLayerOptics).toBe(true);
    expect(caps.waterInfoExecutionMode).toBe('raster');
    expect(caps.fluidExecutionMode).toBe('raster');
    expect(caps.oceanFft).toBe(false);
    expect(caps.waterSurfaceTiledClassification).toBe(false);
  });

  it('selects disabled tier when renderer is not alive, backend is null, or rgba16float is not renderable', () => {
    expect(inspectWaterRenderCapabilities(makeInspection({}, 'lost')).tier).toBe('disabled');
    expect(inspectWaterRenderCapabilities(makeInspection({ backendKind: 'null' })).tier).toBe(
      'disabled',
    );
    const nonRenderable = inspectWaterRenderCapabilities(
      makeInspection({ rgba16floatRenderable: false }),
    );
    expect(nonRenderable).toMatchObject({
      tier: 'disabled',
      ready: false,
      singleLayerOptics: false,
      waterInfoExecutionMode: 'disabled',
      fluidExecutionMode: 'disabled',
      oceanFft: false,
    });
  });
});
