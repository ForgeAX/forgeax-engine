import {
  createKernelStandardPipeline,
  KernelRenderGraphBuilder,
  type KernelStandardGraphTopology,
  type KernelStandardPipelineFrame,
} from '@forgeax/engine-render-kernel';
import { createStandardPbrArtifactReceipt } from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';
import { materialProgramInputs } from '../material-program-inputs';
import {
  SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA,
  SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA,
  SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA,
} from '../temporal/scene-data';
import { createSceneDataCatalog } from '../temporal/scene-data-catalog';

const FORMAT_BYTES_PER_PIXEL: Readonly<Record<string, number>> = {
  rgba16float: 8,
  rg32uint: 8,
  r32uint: 4,
};

function compileDeferredTopology(overrides: Partial<KernelStandardGraphTopology> = {}) {
  const topology: KernelStandardGraphTopology = {
    hdrFormat: 'rgba16float',
    outputFormat: 'bgra8unorm',
    headless: false,
    supportsScene4Bgl: true,
    supportsCompute: true,
    supportsDepth32FloatStencil8: true,
    hasShadowLight: false,
    shadowAtlasDim: 512,
    hasSkybox: false,
    hasTransparent: false,
    bloomEnabled: false,
    fxaaEnabled: false,
    deferredPath: true,
    ...overrides,
  };
  const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
  createKernelStandardPipeline(topology).build(builder, []).unwrap();
  return builder
    .compile({ surfaceSize: { width: 320, height: 180 } })
    .unwrap()
    .inspect();
}

describe('versioned Standard GBuffer admission', () => {
  it('certifies standard-gbuffer/2 on the Standard PBR artifact receipt and preserves it in materialProgramInputs', () => {
    const receipt = createStandardPbrArtifactReceipt();
    expect(receipt.gbuffer).toBe('standard-gbuffer/2');
    const certified = materialProgramInputs({
      program: { entryPoints: [] },
      receipt,
    });
    expect(certified?.gbuffer).toBe('standard-gbuffer/2');

    const legacyReceipt = JSON.parse(JSON.stringify(receipt)) as Record<string, unknown>;
    delete legacyReceipt.gbuffer;
    const uncertified = materialProgramInputs({
      program: { entryPoints: [] },
      receipt: legacyReceipt as never,
    });
    expect(uncertified?.gbuffer).toBeUndefined();
  });

  it('allocates compact standard-gbuffer/4 (r32uint gbuffer-a, 24 B/px across 5 MRTs) with or without SSS', () => {
    for (const deferredSubsurface of [false, true]) {
      const info = compileDeferredTopology({
        compactGbuffer: true,
        deferredSubsurface,
      });
      const resources = new Map(info.resources.map((r) => [r.name, r]));
      expect(resources.get('standard-hdr-color')?.format).toBe('rgba16float');
      expect(resources.get('gbuffer-a')?.format).toBe('r32uint');
      expect(resources.get('gbuffer-b')?.format).toBe('r32uint');
      expect(resources.get('gbuffer-c')?.format).toBe('r32uint');
      expect(resources.get('gbuffer-d')?.format).toBe('r32uint');
      expect(resources.has('standard-gbuffer-normal-packed')).toBe(false);
      expect(resources.has('standard-gbuffer-receiver')).toBe(false);
      expect(resources.has('deferred-lighting-channels')).toBe(false);

      const mrtLabels = ['standard-hdr-color', 'gbuffer-a', 'gbuffer-b', 'gbuffer-c', 'gbuffer-d'];
      const bytesPerPixel = mrtLabels.reduce(
        (sum, label) => sum + (FORMAT_BYTES_PER_PIXEL[resources.get(label)?.format ?? ''] ?? 0),
        0,
      );
      expect(bytesPerPixel).toBe(24);
    }
  });

  it('adds a single 4 B/px r32uint deferred-lighting-channels target when compactGbufferChannels is enabled', () => {
    const info = compileDeferredTopology({
      compactGbuffer: true,
      compactGbufferChannels: true,
    });
    const resources = new Map(info.resources.map((r) => [r.name, r]));
    expect(resources.get('gbuffer-a')?.format).toBe('r32uint');
    expect(resources.get('deferred-lighting-channels')?.format).toBe('r32uint');
    const mrtLabels = [
      'standard-hdr-color',
      'gbuffer-a',
      'gbuffer-b',
      'gbuffer-c',
      'gbuffer-d',
      'deferred-lighting-channels',
    ];
    const bytesPerPixel = mrtLabels.reduce(
      (sum, label) => sum + (FORMAT_BYTES_PER_PIXEL[resources.get(label)?.format ?? ''] ?? 0),
      0,
    );
    expect(bytesPerPixel).toBe(28);
  });

  it('retains full standard-gbuffer/2 rg32uint normal layout when compactGbuffer is disabled', () => {
    const info = compileDeferredTopology({ compactGbuffer: false });
    const resources = new Map(info.resources.map((r) => [r.name, r]));
    expect(resources.get('standard-gbuffer-normal-packed')?.format).toBe('rg32uint');
    expect(resources.get('standard-gbuffer-specular')?.format).toBe('r32uint');
    expect(resources.get('standard-gbuffer-albedo')?.format).toBe('r32uint');
    expect(resources.get('standard-gbuffer-context')?.format).toBe('r32uint');
    expect(resources.get('standard-gbuffer-receiver')?.format).toBe('rg32uint');
    expect(resources.has('gbuffer-a')).toBe(false);
  });

  it.each([
    'forward',
    'deferred',
  ] as const)('publishes supported %s surface schemas and rejects the retired Forward normal schema', (renderPath) => {
    const catalog = createSceneDataCatalog({
      featureIdentity: 'test',
      viewIdentity: 'view',
      generation: 1,
      deviceGeneration: 2,
      planIdentity: 'test:view:1',
      rgba16floatRenderable: true,
      surfaceAdmission: {
        identity: 'surface',
        viewIdentity: 'view',
        generation: 1,
        deviceGeneration: 2,
        lane: 'direct',
        renderPath,
        status: 'available',
        missingContributorIds: [],
        producer:
          renderPath === 'deferred' ? 'standard-deferred-gbuffer' : 'standard-forward-surface-pass',
      },
    });
    const depth = catalog.require(SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA);
    expect(depth.format).toBe('depth32float-stencil8');
    expect(catalog.validate(depth).ok).toBe(true);
    const unavailable = { status: 'unavailable', reason: 'producer-missing' };
    const gbuffer = SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA;
    if (renderPath === 'deferred') {
      const token = catalog.require(gbuffer);
      expect(token.format).toBe('rg32uint');
      expect(catalog.validate(token).ok).toBe(true);
    } else {
      expect(catalog.availabilityFor(gbuffer)).toEqual(unavailable);
      expect(() => catalog.require(gbuffer)).toThrow();
    }
    const retired = SCENE_DATA_STANDARD_SURFACE_NORMAL_V1_SCHEMA;
    expect(catalog.availabilityFor(retired)).toEqual(unavailable);
    expect(() => catalog.require(retired)).toThrow();
  });
});
