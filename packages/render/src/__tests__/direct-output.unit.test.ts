import { mat4 } from '@forgeax/engine-math';
import { RenderGraphBuilder } from '@forgeax/engine-render-graph';
import type { Buffer, RhiDevice, RhiQueue } from '@forgeax/engine-rhi';
import { rhi } from '@forgeax/engine-rhi-null';
import { ok } from '@forgeax/engine-types';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { validateRenderProfile } from '../assembly/renderer-profile';
import {
  directOutputViewControl,
  encodeDirectOutputColor,
  packDirectOutputFlags,
} from '../pipeline/direct-output';
import { prepareStandardLighting } from '../pipeline/standard-lighting/prepare';
import { deriveStandardTopologyInput } from '../pipeline/standard-lighting/topology';
import { standardPipeline } from '../pipeline/standard-pipeline';
import {
  admitForwardDirectOutput,
  DEFAULT_STANDARD_PROFILE,
  forwardDirectOutputActive,
  forwardPrepassDisabled,
  STANDARD_PIPELINE_ID,
} from '../pipeline/standard-profile';
import { resolveSurfaceProfile } from '../record/render-context';
import { VIEW_UNIFORM_BYTES, writeViewUbo } from '../record/view-ubo';
import type { RenderPipelineFrame, RenderPipelineTopology } from '../render-pipeline';
import { admitSsrSpatial } from '../ssr/admission';

function baseTopology(overrides: Partial<RenderPipelineTopology> = {}): RenderPipelineTopology {
  const surface = {
    width: 640,
    height: 360,
    storageFormat: 'rgba8unorm' as const,
    viewFormat: 'rgba8unorm-srgb' as const,
    profile: {
      kind: 'dual-view' as const,
      storageFormat: 'rgba8unorm' as const,
      viewFormat: 'rgba8unorm-srgb' as const,
      viewFormats: ['rgba8unorm-srgb' as const],
      hasDisplayEndpoint: true as const,
    },
    ...(overrides.surface ?? {}),
  };
  return {
    pipelineId: STANDARD_PIPELINE_ID,
    standardProfile: {
      ...DEFAULT_STANDARD_PROFILE,
      renderPath: 'forward',
      directOutput: true,
    },
    config: {
      ambientOcclusion: { enabled: true },
      postEffects: ['forgeax.smaa'],
    },
    shadow: {
      directional: 'disabled',
      pointCount: 0,
      pointMapSize: 256,
      spotCount: 0,
      spotMapSize: 256,
      ...(overrides.shadow ?? {}),
    },
    lane: {
      compute: true,
      storageTexture: true,
      storageBuffer: true,
      multisample: true,
      maxColorAttachments: 4,
      ...(overrides.lane ?? {}),
    },
    opaque: { lane: 'forward', lateOcclusion: false },
    featureTopologySignature: '',
    gpuDrivenTopologySignature: '',
    ...overrides,
    surface,
    camera: {
      postProcessing: true,
      tonemap: 'aces-filmic',
      antialias: 'none',
      bloom: 'on',
      bloomIntensity: 0.5,
      outline: true,
      lensEffects: true,
      chromaticAberration: true,
      lensFlare: true,
      barrelDistortion: true,
      ...(overrides.camera ?? {}),
    },
  };
}

let nullDevice: RhiDevice;
beforeAll(async () => {
  const adapter = (await rhi.requestAdapter()).unwrap();
  nullDevice = (await adapter.requestDevice()).unwrap();
});

function compileDirect(
  topology: RenderPipelineTopology,
  observationCaptureDomains?: readonly ('final-display' | 'linear-hdr' | 'linear-ldr')[],
) {
  const graph = new RenderGraphBuilder<RenderPipelineFrame>();
  const prepared = prepareStandardLighting({
    local: [],
    view: mat4.create(),
    projection: mat4.create(),
    near: 0.1,
    far: 100,
    grid: { x: 4, y: 3, z: 4 },
    lightCount: 1,
    renderPath: 'forward',
  });
  if (!prepared.ok) throw prepared.error;
  const standardLighting = deriveStandardTopologyInput({
    kind: 'no-local-lights',
    prepared: prepared.value,
  });
  if (!standardLighting.ok) throw standardLighting.error;
  const built = standardPipeline.build(
    {
      graph,
      standardLighting: standardLighting.value,
      contributeFeatures: () => ok(undefined),
      projectGpuDriven: () => ok(undefined),
      capabilities: {
        rgba16floatRenderable: false,
        rg16floatRenderable: false,
        rg11b10ufloatRenderable: false,
      },
      ...(observationCaptureDomains === undefined ? {} : { observationCaptureDomains }),
    },
    topology,
  );
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  return graph.compile({
    device: nullDevice,
    surfaceSize: { width: topology.surface.width, height: topology.surface.height },
  });
}

describe('Forward directOutput contract', () => {
  it('validates directOutput only on Standard Forward', () => {
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'forward',
        directOutput: true,
      }),
    ).toBeUndefined();
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'deferred',
        directOutput: true,
      }),
    ).toContain('Standard forward');
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        directOutput: 'yes' as unknown as boolean,
      }),
    ).toContain('boolean');
  });

  it('allows raw-only surface configuration without float render attachments only in directOutput', () => {
    const blocked = resolveSurfaceProfile('rgba8unorm', 'rgba8unorm-srgb', {
      surfaceViewFormats: false,
      rawAttachment: true,
      floatRenderAttachment: false,
    });
    expect(blocked.ok).toBe(false);

    const admitted = resolveSurfaceProfile('rgba8unorm', 'rgba8unorm-srgb', {
      surfaceViewFormats: false,
      rawAttachment: true,
      floatRenderAttachment: false,
      directOutput: true,
    });
    expect(admitted.ok).toBe(true);
    if (admitted.ok) {
      expect(admitted.value.kind).toBe('raw-only');
      expect(admitted.value.storageFormat).toBe('rgba8unorm');
    }
  });

  it('disables incompatible post/screen features and preserves MSAA in topology admission', () => {
    const profile = {
      ...DEFAULT_STANDARD_PROFILE,
      renderPath: 'forward' as const,
      directOutput: true,
    };
    expect(forwardDirectOutputActive(profile)).toBe(true);
    expect(forwardPrepassDisabled(profile)).toBe(true);

    const msaaFxaa = admitForwardDirectOutput(
      baseTopology({
        camera: {
          postProcessing: true,
          tonemap: 'aces-filmic',
          antialias: 'msaa-fxaa',
          bloom: 'on',
          bloomIntensity: 1,
          outline: true,
          lensEffects: true,
          chromaticAberration: true,
          lensFlare: true,
          barrelDistortion: true,
          dynamicResolution: { minScale: 0.5, maxScale: 1, targetFrameMs: 16.6 },
        },
        inlineSsr: true,
        projectedDecals: [[]],
        forwardContactShadows: true,
        forwardCapsuleShadows: true,
        water: true,
        atmosphere: true,
        temporal: { taa: false, motionBlur: true },
        forwardDirectionalShadow: { mode: 'screen', ambientOcclusion: true },
      }),
    );
    expect(msaaFxaa.camera.antialias).toBe('msaa');
    expect(msaaFxaa.camera.postProcessing).toBe(false);
    expect(msaaFxaa.camera.bloom).toBe('off');
    expect(msaaFxaa.camera.dynamicResolution).toBeUndefined();
    expect(msaaFxaa.config?.ambientOcclusion?.enabled).toBe(false);
    expect(msaaFxaa.config?.postEffects).toEqual([]);
    expect(msaaFxaa.inlineSsr).toBeUndefined();
    expect(msaaFxaa.projectedDecals).toBeUndefined();
    expect(msaaFxaa.water).toBeUndefined();
    expect(msaaFxaa.atmosphere).toBe(false);
    expect(msaaFxaa.forwardDirectionalShadow).toEqual({
      mode: 'raw',
      reason: 'forward-direct-output',
    });

    const taa = admitForwardDirectOutput(
      baseTopology({
        camera: {
          postProcessing: true,
          tonemap: 'none',
          antialias: 'taa',
          bloom: 'off',
          bloomIntensity: 0,
        },
      }),
    );
    expect(taa.camera.antialias).toBe('none');
  });

  it('compiles 1x directOutput straight into the display surface with depth discard and zero post passes', () => {
    const compiled = compileDirect(baseTopology());
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    const passNames = info.passes.map((pass) => pass.name);
    const resourceLabels = info.resources.map((res) => res.label);

    expect(passNames).toContain('main');
    expect(passNames).toContain('transparent');
    expect(
      passNames.filter((name) =>
        /^(standard-scene-surface|standard-grade|standard-final|standard-output|output-transform|bloom-|fxaa|ssao-|ssr-|hzb-)/.test(
          name,
        ),
      ),
    ).toEqual([]);
    expect(resourceLabels).not.toContain('scene-color');
    expect(resourceLabels).not.toContain('scene-color-msaa');

    const mainPass = info.passes.find((pass) => pass.name === 'main');
    const transparentPass = info.passes.find((pass) => pass.name === 'transparent');
    expect(mainPass?.rasterBatch).toBeDefined();
    expect(transparentPass?.rasterBatch).toBe(mainPass?.rasterBatch);
    expect(mainPass?.accesses).toContainEqual({
      resource: 'surface',
      usage: 'color-attachment',
    });
  });

  it('compiles 4x MSAA directOutput with surface-format MSAA resolving directly into the display surface', () => {
    const compiled = compileDirect(
      baseTopology({
        surface: {
          width: 640,
          height: 360,
          storageFormat: 'bgra8unorm',
          viewFormat: 'bgra8unorm-srgb',
          profile: {
            kind: 'dual-view',
            storageFormat: 'bgra8unorm',
            viewFormat: 'bgra8unorm-srgb',
            viewFormats: ['bgra8unorm-srgb'],
            hasDisplayEndpoint: true,
          },
        },
        camera: {
          postProcessing: false,
          tonemap: 'aces-filmic',
          antialias: 'msaa',
          bloom: 'off',
          bloomIntensity: 0,
        },
      }),
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const info = compiled.value.inspect();
    const passNames = info.passes.map((pass) => pass.name);
    expect(passNames).not.toContain('standard-grade');
    expect(passNames).not.toContain('standard-output-encoding');
    expect(info.resources.find((r) => r.label === 'scene-color')).toBeUndefined();
    expect(info.resources.find((r) => r.label === 'scene-color-msaa')?.descriptor).toMatchObject({
      format: 'bgra8unorm',
      sampleCount: 4,
    });
    const mainPass = info.passes.find((pass) => pass.name === 'main');
    const transparentPass = info.passes.find((pass) => pass.name === 'transparent');
    expect(transparentPass?.rasterBatch).toBe(mainPass?.rasterBatch);
  });

  it('uses an 8-bit copyable observation target only when raw-only requests final-display capture', () => {
    const rawOnlySurface = {
      width: 320,
      height: 180,
      storageFormat: 'rgba8unorm' as const,
      viewFormat: 'rgba8unorm' as const,
      profile: {
        kind: 'raw-only' as const,
        storageFormat: 'rgba8unorm' as const,
        viewFormat: 'rgba8unorm' as const,
        viewFormats: [] as const,
        hasDisplayEndpoint: false as const,
      },
    };
    const withoutObs = compileDirect(baseTopology({ surface: rawOnlySurface }));
    expect(withoutObs.ok).toBe(true);
    if (withoutObs.ok) {
      const labels = withoutObs.value.inspect().resources.map((r) => r.label);
      expect(labels).not.toContain('standard-direct-observed');
      expect(withoutObs.value.inspect().passes.map((p) => p.name)).not.toContain(
        'standard-observed-present',
      );
    }

    const withObs = compileDirect(baseTopology({ surface: rawOnlySurface }), ['final-display']);
    expect(withObs.ok).toBe(true);
    if (withObs.ok) {
      const info = withObs.value.inspect();
      expect(
        info.resources.find((r) => r.label === 'standard-direct-observed')?.descriptor,
      ).toMatchObject({
        format: 'rgba8unorm',
        sampleCount: 1,
      });
      const names = info.passes.map((p) => p.name);
      expect(names).toContain('final-display-observation');
      expect(names).toContain('standard-observed-present');
    }
  });

  it('packs View UBO direct-output lanes and encodes clearColor consistently across tone curves', () => {
    const writes: { offset: number; data: Float32Array }[] = [];
    const queue = {
      writeBuffer: vi.fn((_buf: Buffer, offset: number, data: ArrayBufferView) => {
        writes.push({
          offset,
          data: new Float32Array(
            data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
          ),
        });
        return ok(undefined);
      }),
    } as unknown as RhiQueue;
    const camera = {
      world: mat4.create(),
      position: [0, 1, 5] as const,
      rotation: [0, 0, 0, 1] as const,
      fov: Math.PI / 3,
      near: 0.1,
      far: 100,
      aspect: 1,
      projection: 'perspective' as const,
      orthoSize: 5,
      clearColor: [0.5, 0.25, 0.1, 1] as const,
      tonemap: 'aces-filmic' as const,
      exposure: 1.5,
      whitePoint: 2.0,
      antialias: 'none' as const,
      bloom: false,
      bloomIntensity: 0,
      bloomThreshold: 1,
      postProcessing: false,
      transparency: 'sorted' as const,
      layers: 0xffffffff,
    };
    const control = directOutputViewControl(camera, 'srgb');
    writeViewUbo(
      queue,
      {} as Buffer,
      camera,
      {
        direction: [0, -1, 0],
        color: [1, 1, 1],
        intensity: 1,
        castShadow: false,
        contactShadowLength: 0,
      },
      { directional: undefined, local: [], cascades: undefined, pointShadow: [] },
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      0,
      { width: 100, height: 100 },
      undefined,
      0,
      undefined,
      0,
      undefined,
      false,
      false,
      false,
      false,
      undefined,
      control,
    );
    const displayWrite = writes.find((w) => w.offset === 0);
    expect(displayWrite?.data.byteLength).toBe(VIEW_UNIFORM_BYTES);
    expect(displayWrite?.data[236]).toBe(1.5);
    expect(displayWrite?.data[237]).toBe(2.0);
    expect(displayWrite?.data[238]).toBe(0);
    expect(displayWrite?.data[239]).toBe(-packDirectOutputFlags(control));
    expect(displayWrite?.data[349]).toBe(0);
    expect(displayWrite?.data[350]).toBe(0);
    expect(displayWrite?.data[351]).toBe(0);

    const encodedNone = encodeDirectOutputColor(
      [0.214041, 0.214041, 0.214041, 0.75],
      directOutputViewControl({ tonemap: 'none', exposure: 5, whitePoint: 1 }, 'srgb'),
    );
    expect(encodedNone[0]).toBeCloseTo(0.5, 2);
    expect(encodedNone[3]).toBe(0.75);

    const encodedAces = encodeDirectOutputColor([1.0, 0.5, 0.25, 1], control);
    expect(encodedAces[0]).toBeGreaterThan(0.8);
    expect(encodedAces[0]).toBeLessThanOrEqual(1);
    expect(encodedAces[1]).toBeGreaterThan(encodedAces[2]);
    expect(encodedAces[3]).toBe(1);
  });

  it('reports forward-direct-output in SSR spatial admission', () => {
    const admission = admitSsrSpatial({
      camera: {
        projection: 'perspective',
        near: 0.1,
        far: 100,
        screenSpaceReflection: { maxDistance: 10, thickness: 0.2, maxRoughness: 0.5 },
      },
      environment: {
        lane: 'forward',
        directOutput: true,
        forwardPrepass: true,
        m0: { status: 'admitted' },
        sceneInputs: true,
        temporal: true,
        reflectionFallback: true,
        capabilities: {
          compute: true,
          storageTexture: true,
          rgba16floatRenderable: true,
          r32floatSampledStorage: true,
        },
      },
    });
    expect(admission.status).toBe('fallback-only');
    expect(admission.failure?.detail.reason).toBe('forward-direct-output');
  });
});
