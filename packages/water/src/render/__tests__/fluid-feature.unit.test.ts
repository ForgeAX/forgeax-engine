import {
  type BufferId,
  type KernelAssetApi,
  KernelRenderGraphBuilder,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import {
  createWaterFluidKernelFeature,
  resolveWaterFluidExecutionMode,
  type WaterFluidFrameInput,
} from '../fluid-kernel-feature';

function sampleFrame(deltaSeconds = 1 / 30): WaterFluidFrameInput {
  return {
    key: 'fluid-raster-test',
    bodyGuid: 'body-raster-1',
    centerXZ: [0, 0],
    extentXZ: [24, 24],
    resolution: [16, 16],
    deltaSeconds,
    flatRestDepthM: 2,
    useWaterInfoTexture: false,
  };
}

it('selects compute, WebGL2 float raster fallback, or disabled for Water Fluid simulation', () => {
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: true,
      supportsStorageTexture: true,
    }),
  ).toBe('compute');
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: false,
      supportsStorageTexture: false,
      rgba32floatRenderable: true,
      rgba16floatRenderable: true,
    }),
  ).toBe('raster');
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: false,
      supportsStorageTexture: false,
      rgba32floatRenderable: false,
      rgba16floatRenderable: true,
    }),
  ).toBe('raster');
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: true,
      supportsStorageTexture: false,
      rgba32floatRenderable: false,
      rgba16floatRenderable: true,
    }),
  ).toBe('raster');
  expect(
    resolveWaterFluidExecutionMode({
      supportsCompute: false,
      supportsStorageTexture: false,
      rgba32floatRenderable: false,
      rgba16floatRenderable: false,
    }),
  ).toBe('disabled');
});

it.each([
  {
    rgba32floatRenderable: true,
    expectedFormat: 'rgba32float' as const,
    expectedCode: TEXTURE_FORMAT_RGBA32_FLOAT,
  },
  {
    rgba32floatRenderable: false,
    expectedFormat: 'rgba16float' as const,
    expectedCode: TEXTURE_FORMAT_RGBA16_FLOAT,
  },
])('runs Water Fluid kernel feature in non-compute raster mode ($expectedFormat) with zero STORAGE_BINDING and ping-pong separation', ({
  rgba32floatRenderable,
  expectedFormat,
  expectedCode,
}) => {
  const registeredShaders: { label?: string; code: string; compute?: string }[] = [];
  const createdTextures: { label?: string; format: number; usage: number }[] = [];
  let nextId = 1;
  const assets: KernelAssetApi = {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: (desc) => {
      createdTextures.push({ label: desc.label, format: desc.format, usage: desc.usage });
      return ok(nextId++ as TextureId);
    },
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as BufferId),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: (desc) => {
      registeredShaders.push({
        label: desc.label,
        code: desc.code ?? '',
        compute: desc.computeEntryPoint,
      });
      return ok(nextId++ as ShaderProgramId);
    },
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };

  const handle = createWaterFluidKernelFeature(assets, {
    supportsCompute: false,
    supportsStorageTexture: false,
    rgba32floatRenderable,
    rgba16floatRenderable: true,
  }).unwrap();
  try {
    expect(handle.mode).toBe('raster');
    expect(handle.inspect().mode).toBe('raster');
    expect(handle.inspect().stateFormat).toBe(expectedFormat);

    const setRes = handle.setFrames([sampleFrame()], () => undefined);
    expect(setRes).toEqual({ ok: true, value: 1 });

    expect(registeredShaders.length).toBeGreaterThan(0);
    expect(registeredShaders.some((s) => s.compute !== undefined)).toBe(false);
    expect(registeredShaders.some((s) => s.code.includes('@compute'))).toBe(false);
    expect(registeredShaders.some((s) => s.code.includes('texture_storage_2d'))).toBe(false);

    expect(createdTextures.length).toBeGreaterThanOrEqual(3);
    for (const tex of createdTextures) {
      expect(tex.usage & 0x08, `${tex.label} must not request STORAGE_BINDING`).toBe(0);
    }
    const stateTextures = createdTextures.filter((t) => t.label?.includes('state'));
    expect(stateTextures.length).toBeGreaterThanOrEqual(2);
    for (const st of stateTextures) {
      expect(st.format).toBe(expectedCode);
    }

    const graph = new KernelRenderGraphBuilder<never>();
    const computeSpy = vi.spyOn(graph, 'addComputePass');
    const rasterSpy = vi.spyOn(graph, 'addRasterPass');
    const dummyTargets = {
      sceneColor: graph
        .createTexture('color', { format: 'rgba16float', width: 16, height: 16 })
        .unwrap(),
      sceneDepth: graph
        .createTexture('depth', { format: 'depth32float', width: 16, height: 16 })
        .unwrap(),
      currentColor: graph
        .createTexture('curr', { format: 'rgba16float', width: 16, height: 16 })
        .unwrap(),
    };
    expect(handle.feature.install(graph, dummyTargets as never).ok).toBe(true);
    expect(computeSpy).not.toHaveBeenCalled();
    expect(rasterSpy.mock.calls.length).toBeGreaterThan(0);

    for (const [passName, desc] of rasterSpy.mock.calls) {
      const writeTargets = new Set(desc.colorAttachments.map((att) => att.target));
      for (const readRef of desc.reads ?? []) {
        const readTarget =
          typeof readRef === 'object' && 'texture' in readRef ? readRef.texture : readRef;
        expect(
          writeTargets.has(readTarget as never),
          `${passName} must not read and write the same ping-pong texture`,
        ).toBe(false);
      }
    }
  } finally {
    handle.dispose();
  }
});

it('disables Water Fluid cleanly when neither compute nor float render targets are supported', () => {
  let shaderCount = 0;
  let texCount = 0;
  const assets: KernelAssetApi = {
    createMesh: () => ok(1 as never),
    destroyMesh: () => ok(undefined),
    createTexture: () => {
      texCount++;
      return ok(1 as TextureId);
    },
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(1 as never),
    uploadDynamicTexture: () => ok(false),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(1 as BufferId),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(1 as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: () => {
      shaderCount++;
      return ok(1 as ShaderProgramId);
    },
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(1 as never),
    destroyMaterial: () => ok(undefined),
  };
  const handle = createWaterFluidKernelFeature(assets, {
    supportsCompute: false,
    supportsStorageTexture: false,
    rgba32floatRenderable: false,
    rgba16floatRenderable: false,
  }).unwrap();
  expect(handle.mode).toBe('disabled');
  expect(handle.supported).toBe(false);
  expect(handle.setFrames([sampleFrame()], () => undefined)).toEqual({ ok: true, value: 0 });
  expect(shaderCount).toBe(0);
  expect(texCount).toBe(0);
  handle.dispose();
});
