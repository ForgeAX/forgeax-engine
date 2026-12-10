import { World } from '@forgeax/engine-ecs';
import {
  type BufferId,
  type KernelAssetApi,
  KernelRenderGraphBuilder,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-types';
import {
  WATER_SYSTEM_RESOURCE,
  type WaterBodySnapshot,
  type WaterSystem,
  type WaterZoneGroundSnapshot,
} from '@forgeax/engine-water';
import { expect, it, vi } from 'vitest';
import { EcsWaterOceanSync } from '../../kernel/ecs-water-ocean-sync';
import { createWaterOceanFftKernelFeature } from '../ocean-fft-kernel-feature';
import { isWaterInfoBodyGeometryAccepted, isWaterInfoGroundCurrent } from '../water-info-feature';
import {
  createWaterInfoKernelFeature,
  WATER_INFO_MERGE_RASTER_PASS,
  type WaterInfoCapture,
} from '../water-info-kernel-feature';

function bodyGeometryState(overrides: Record<string, unknown> = {}) {
  return {
    dirty: new Set(),
    outputs: { geometry: 'ready' },
    outputGenerations: { geometry: 4 },
    outputReceipts: { geometry: { outputGeneration: 4 } },
    ...overrides,
  } as unknown as Pick<
    WaterBodySnapshot,
    'dirty' | 'outputs' | 'outputGenerations' | 'outputReceipts'
  >;
}

it('defers a Zone while the participating Body geometry is dirty or not accepted', () => {
  expect(isWaterInfoBodyGeometryAccepted(bodyGeometryState({ dirty: new Set(['geometry']) }))).toBe(
    false,
  );
  expect(
    isWaterInfoBodyGeometryAccepted(bodyGeometryState({ outputs: { geometry: 'unsupported' } })),
  ).toBe(false);
  expect(isWaterInfoBodyGeometryAccepted(bodyGeometryState({ outputReceipts: {} }))).toBe(false);
  expect(
    isWaterInfoBodyGeometryAccepted(
      bodyGeometryState({ outputReceipts: { geometry: { outputGeneration: 3 } } }),
    ),
  ).toBe(false);
});

it('accepts only the current Body geometry receipt', () => {
  expect(isWaterInfoBodyGeometryAccepted(bodyGeometryState())).toBe(true);
});

it('accepts dirty Zone ground input from the matching Zone generation', () => {
  expect(isWaterInfoGroundCurrent(undefined, 7)).toBe(true);
  expect(
    isWaterInfoGroundCurrent({ dirty: false, zoneGeneration: 7 } as WaterZoneGroundSnapshot, 7),
  ).toBe(true);
  expect(
    isWaterInfoGroundCurrent({ dirty: true, zoneGeneration: 7 } as WaterZoneGroundSnapshot, 7),
  ).toBe(true);
  expect(
    isWaterInfoGroundCurrent({ dirty: false, zoneGeneration: 6 } as WaterZoneGroundSnapshot, 7),
  ).toBe(false);
});

function createWaterKernelTestAssets() {
  let nextId = 1;
  const shaders: {
    label?: string;
    code: string;
    compute?: string;
    colorFormats?: readonly string[];
  }[] = [];
  const textures: { label?: string; format: number; usage: number }[] = [];
  const buffers: { label?: string; usage: number }[] = [];
  const assets: KernelAssetApi = {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: (desc) => {
      textures.push({ label: desc.label, format: desc.format, usage: desc.usage });
      return ok(nextId++ as TextureId);
    },
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: (desc) => {
      buffers.push({ label: desc.label, usage: desc.usage });
      return ok(nextId++ as BufferId);
    },
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: (desc) => {
      shaders.push({
        label: desc.label,
        code: desc.code ?? '',
        compute: desc.computeEntryPoint,
        colorFormats: desc.colorFormats,
      });
      return ok(nextId++ as ShaderProgramId);
    },
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };
  return { assets, shaders, textures, buffers };
}

function makeWaterInfoCapture(): WaterInfoCapture {
  const tri = new Float32Array([
    -1, -1, 0.5, 5, 0.1, 0.2, 1, -1, 0.5, 5, 0.1, 0.2, 0, 1, 0.5, 5, 0.1, 0.2,
  ]);
  return {
    key: 'zone-0:main',
    group: 'group-0',
    captureZM: 10,
    waterVertices: tri,
    groundVertices: tri,
    dilationVertices: new Float32Array(0),
    context: {
      centerXZ: [0, 0],
      extentXZ: [64, 64],
      widthPx: 32,
      heightPx: 32,
      format: 'rgba16f',
      waterYMinM: -2,
      waterYMaxM: 4,
      groundYMinM: -10,
      blurRadius: 1,
      sourceDigest: 'digest-v1',
    },
  };
}

it('runs WaterInfo kernel feature via 2-MRT fullscreen raster fallback when supportsCompute is false', () => {
  const { assets, shaders, textures } = createWaterKernelTestAssets();
  const handle = createWaterInfoKernelFeature(assets, { supportsCompute: false }).unwrap();
  try {
    expect(handle.mode).toBe('raster');
    expect(handle.inspect().mode).toBe('raster');
    expect(shaders.some((s) => s.compute !== undefined || s.code.includes('@compute'))).toBe(false);
    expect(shaders.some((s) => s.code.includes('texture_storage_2d'))).toBe(false);
    // Raster vertex shader aligns to water-info-raster.wgsl (@location(0) position: vec4<f32>, @location(1) flow: vec2<f32>)
    expect(shaders[0]?.code).toContain('@location(0) position: vec4<f32>');
    expect(shaders[0]?.code).toContain('@location(1) flow: vec2<f32>');
    // Merge raster shader declares 2-MRT outputs (info + bed)
    const mergeShaders = shaders.filter((s) => s.label?.includes('merge-raster'));
    expect(mergeShaders.length).toBeGreaterThanOrEqual(2);
    for (const ms of mergeShaders) {
      expect(ms.colorFormats).toHaveLength(2);
    }

    const res = handle.set([makeWaterInfoCapture()]);
    expect(res.accepted).toEqual(['zone-0:main']);
    expect(res.refused).toEqual([]);

    // Zero STORAGE_BINDING on any published texture; RENDER_ATTACHMENT present.
    for (const tex of textures) {
      expect(tex.usage & 0x08, `${tex.label} must not use STORAGE_BINDING`).toBe(0);
    }

    const graph = new KernelRenderGraphBuilder<never>();
    const computeSpy = vi.spyOn(graph, 'addComputePass');
    const rasterSpy = vi.spyOn(graph, 'addRasterPass');
    const color = graph
      .createTexture('color', { format: 'rgba16float', width: 32, height: 32 })
      .unwrap();
    const depth = graph
      .createTexture('depth', { format: 'depth32float', width: 32, height: 32 })
      .unwrap();
    expect(
      handle.feature.install(graph, {
        sceneColor: color,
        sceneDepth: depth,
        currentColor: color,
      } as never).ok,
    ).toBe(true);

    expect(computeSpy).not.toHaveBeenCalled();
    const mergePasses = rasterSpy.mock.calls.filter(([name]) =>
      name.startsWith(WATER_INFO_MERGE_RASTER_PASS),
    );
    expect(mergePasses.length).toBeGreaterThan(0);
    // Every raster merge pass writes 2 MRT attachments (published info + bed)
    for (const [, desc] of mergePasses) {
      expect(desc.colorAttachments).toHaveLength(2);
    }
  } finally {
    handle.dispose();
  }
});

it('runs WaterInfo kernel feature via compute merge when supportsCompute is true', () => {
  const { assets, shaders } = createWaterKernelTestAssets();
  const handle = createWaterInfoKernelFeature(assets, { supportsCompute: true }).unwrap();
  try {
    expect(handle.mode).toBe('compute');
    expect(shaders.some((s) => s.compute === 'cs_main')).toBe(true);
    const graph = new KernelRenderGraphBuilder<never>();
    const computeSpy = vi.spyOn(graph, 'addComputePass');
    const color = graph
      .createTexture('color', { format: 'rgba16float', width: 32, height: 32 })
      .unwrap();
    const depth = graph
      .createTexture('depth', { format: 'depth32float', width: 32, height: 32 })
      .unwrap();
    expect(
      handle.feature.install(graph, {
        sceneColor: color,
        sceneDepth: depth,
        currentColor: color,
      } as never).ok,
    ).toBe(true);
    expect(computeSpy).toHaveBeenCalled();
  } finally {
    handle.dispose();
  }
});

it('gates Ocean FFT cleanly to gerstner-fallback with zero compute shaders/buffers/passes when supportsCompute is false', () => {
  const { assets, shaders, textures, buffers } = createWaterKernelTestAssets();
  const handle = createWaterOceanFftKernelFeature(assets, { supportsCompute: false }).unwrap();
  try {
    expect(handle.mode).toBe('gerstner-fallback');
    expect(handle.inspect().mode).toBe('gerstner-fallback');
    expect(shaders).toHaveLength(0);
    expect(textures).toHaveLength(0);
    expect(buffers).toHaveLength(0);

    const setRes = handle.set({
      config: {
        fftResolution: 64,
        domainLengthM: 64,
        normalDomainSizeM: 64,
        gravityMPerSec2: 9.81,
        phillipsAmplitude: 0.002,
        windAngleDegrees: 0,
        windSpeedMPerSec: 8,
        windAlignment: 2,
        timeScale: 1,
      },
      displacementScale: 1,
      timeSeconds: 1,
      revision: 1,
      noise: undefined,
      paused: false,
    });
    expect(setRes.ok).toBe(false);
    if (!setRes.ok) expect(setRes.error).toBe('gerstner-fallback');
    expect(handle.output()).toBeUndefined();

    const graph = new KernelRenderGraphBuilder<never>();
    const computeSpy = vi.spyOn(graph, 'addComputePass');
    const rasterSpy = vi.spyOn(graph, 'addRasterPass');
    const color = graph
      .createTexture('color', { format: 'rgba16float', width: 32, height: 32 })
      .unwrap();
    const depth = graph
      .createTexture('depth', { format: 'depth32float', width: 32, height: 32 })
      .unwrap();
    expect(
      handle.feature.install(graph, {
        sceneColor: color,
        sceneDepth: depth,
        currentColor: color,
      } as never).ok,
    ).toBe(true);
    expect(computeSpy).not.toHaveBeenCalled();
    expect(rasterSpy).not.toHaveBeenCalled();

    // EcsWaterOceanSync also transitions cleanly to gerstner-fallback without creating FFT passes.
    const world = new World();
    const mockPatch = {
      recipe: {
        guid: 'ocean-patch-test',
        asset: {
          kind: 'water-ocean-patch',
          configurationVersion: 1,
          oceanPatchConfig: {
            algorithm: 'ocean-spectrum-fft/2',
            fftResolution: 64,
            domainLengthM: 64,
            normalDomainSizeM: 64,
            gravityMPerSec2: 9.81,
            phillipsAmplitude: 0.002,
            windAngleDegrees: 0,
            windSpeedMPerSec: 8,
            windAlignment: 2,
            timeScale: 1,
            chopHack: 1,
            noiseTextureGuid: 'noise-guid',
          },
        },
      },
      inspect: () => ({ state: { status: 'active' as const } }),
      bindNoiseRevision: () => {},
      frame: () => undefined,
      discarded: () => {},
    };
    const waterSystem = {
      oceanPatch: () => mockPatch,
    } as unknown as WaterSystem;
    world.insertResource(WATER_SYSTEM_RESOURCE, waterSystem);
    const oceanSync = new EcsWaterOceanSync();
    const enableSpy = vi.fn(() => ok(handle));
    const setFeatureEnabled = vi.fn(() => true);
    oceanSync.sync(
      world,
      {
        supportsCompute: false,
        enableWaterOceanFft: enableSpy,
        setFeatureEnabled,
        waterOceanNoise: () => undefined,
        readbackTicket: async () => ok({ width: 1, height: 1, pixels: new Uint8Array(4) }),
      },
      1,
    );
    expect(enableSpy).not.toHaveBeenCalled();
    expect(oceanSync.status().mode).toBe('gerstner-fallback');
    expect(oceanSync.status().active).toBe(false);
    expect(oceanSync.status().issues).toContainEqual({ kind: 'gerstner-fallback' });
    expect(oceanSync.output()).toBeUndefined();
  } finally {
    handle.dispose();
  }
});
