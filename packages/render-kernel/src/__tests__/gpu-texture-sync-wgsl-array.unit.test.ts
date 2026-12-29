import { RENDER_GPU_TEXTURE_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-gpu-texture';
import type { AssetHandle, GpuTextureAsset, TextureGeneratorAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { ok } from '../errors';
import type {
  KernelGraphResourceRegistry,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
} from '../graph/types';
import type { BufferId, ShaderProgramId, TextureId } from '../handles';
import {
  EcsGpuTextureSync,
  type GpuTextureBakeHostAdapter,
  type GpuTextureBakeRegistryLike,
} from '../host-bridge/gpu-texture-sync';

function runAndCaptureUniformBytes(
  recipe: TextureGeneratorAsset,
  outputName: string,
  width: number,
  height: number,
): Uint8Array {
  const generatorGuid = '11111111-1111-4111-8111-111111111111';
  const genHandle = 10 as unknown as AssetHandle;
  const texHandle = 20 as unknown as AssetHandle;
  const gpuAsset: GpuTextureAsset = {
    kind: 'gpu-texture',
    source: { kind: 'generated', generator: generatorGuid, output: outputName },
    shape: { viewDimension: '2d', extent: { width, height } },
    format: recipe.outputs[outputName]?.format ?? 'rgba16float',
    colorSpace: 'linear',
    mips: { kind: 'none' },
  };

  const registry: GpuTextureBakeRegistryLike = {
    findByGuid(guid) {
      return guid === generatorGuid ? genHandle : undefined;
    },
    revision(handle) {
      return Number(handle) === Number(genHandle) ? { ok: true, value: 1 } : { ok: false };
    },
    snapshot(handle) {
      if (Number(handle) !== Number(genHandle)) return { ok: false };
      return {
        ok: true,
        value: {
          read<T>() {
            return { ok: true, value: recipe as unknown as T };
          },
          dispose() {},
        },
      };
    },
  };

  let installedFeature: KernelRenderFeature<never> | undefined;
  let nextTexId = 100;
  let nextProgId = 200;
  const host: GpuTextureBakeHostAdapter = {
    assets: {
      createTexture: () => ok(++nextTexId as TextureId),
      destroyTexture: () => true,
      createBuffer: () => ok(1 as BufferId),
      destroyBuffer: () => true,
      registerShaderProgram: () => ok(++nextProgId as ShaderProgramId),
      destroyShaderProgram: () => true,
    } as unknown as GpuTextureBakeHostAdapter['assets'],
    supportsCompute: true,
    registerExternalTexture() {},
    unregisterExternalTexture() {
      return true;
    },
    installKernelFeature(feature) {
      installedFeature = feature as unknown as KernelRenderFeature<never>;
      return ok(undefined);
    },
    uninstallKernelFeature() {
      return true;
    },
  };

  const sync = new EcsGpuTextureSync(host);
  const key = sync.ensureGeneratedTexture(registry, texHandle, gpuAsset);
  expect(key).toBe(Number(texHandle));
  sync.prepareFrame();
  expect(installedFeature).toBeDefined();

  let captured: Uint8Array | undefined;
  let nextGraphTex = 1;
  const builder = {
    importTexture: () => ok(nextGraphTex++),
    createTexture: () => ok(nextGraphTex++),
    view: (h: unknown) => h,
    addRasterPass: (
      _name: string,
      desc: { prepare?: (frame: never, resources: KernelGraphResourceRegistry) => void },
    ) => {
      const resources = {
        beginBindingSet: () => ({
          bindUniformSlice() {},
          finish: () => 1,
        }),
        writeUniform(bytes: Uint8Array) {
          captured = new Uint8Array(bytes);
          return { offset: 0, length: bytes.byteLength };
        },
        bindTexture() {},
      } as unknown as KernelGraphResourceRegistry;
      desc.prepare?.(undefined as never, resources);
      return ok(undefined);
    },
  } as unknown as KernelRenderGraphBuilderLike<never>;

  const res = installedFeature?.install(builder);
  expect(res?.ok).toBe(true);
  sync.dispose();
  if (captured === undefined) throw new Error('expected raster pass to write uniform bytes');
  return captured;
}

describe('EcsGpuTextureSync packFromWgslStruct fixed-size vec4 arrays (unit)', () => {
  it('packs array<vec4<f32>, 8> and array<vec4<f32>, 2> fields in proc-studio-env.wgsl at exact stride-16 offsets', () => {
    const cardColors = new Array<number>(32).fill(0);
    cardColors.splice(0, 4, 1.0, 0.9, 0.8, 9.5);
    cardColors.splice(4, 4, 0.0, 0.0, 0.0, -0.75);
    cardColors.splice(28, 4, 0.25, 0.5, 1.0, 3.25);

    const cardConfigs = new Array<number>(32).fill(0);
    cardConfigs.splice(0, 4, 1.1, 0.2, 0.15, 0.65);
    cardConfigs.splice(4, 4, -0.5, 0.05, 0.2, 0.6);
    cardConfigs.splice(28, 4, -2.5, 0.4, 0.3, 0.45);

    const cardSoftness = [0.04, 0.06, 0.16, 0.16, 0.16, 0.16, 0.16, 0.09];

    const recipe: TextureGeneratorAsset = {
      kind: 'texture-generator',
      values: {
        zenithColor: [0.2, 0.25, 0.3, 1],
        horizonColor: [0.1, 0.12, 0.14, 1],
        floorColor: [0.05, 0.05, 0.05, 1],
        keyColor: [1, 1, 1, 5],
        keyConfig: [0.8, 0.5, 0.4, 0.3],
        fillColor: [0.7, 0.8, 1, 2],
        fillConfig: [-1.7, 0.4, 0.5, 0.4],
        rimColor: [1, 0.9, 0.8, 3],
        rimConfig: [-2.6, 0.5, 0.3, 0.2],
        overheadColor: [1, 1, 1, 4],
        overheadConfig: [0.6, 0.12, 0.7, 1.25],
        cardMeta: [8, 0, 0, 0],
        cardColors,
        cardConfigs,
        cardSoftness,
      },
      inputs: {},
      outputs: {
        equirect: {
          shape: { viewDimension: '2d', extent: { width: 256, height: 128 } },
          format: 'rgba16float',
          colorSpace: 'linear',
          mips: { kind: 'none' },
        },
      },
      transient: {},
      passes: [
        {
          kind: 'raster',
          program: { module: 'forgeax::proc-studio-env', fragmentEntry: 'fs_studio_env' },
          reads: {},
          writes: ['equirect'],
        },
      ],
    };

    expect(RENDER_GPU_TEXTURE_WGSL_ASSETS['ecs/gpu-texture/proc-studio-env']).toContain(
      'array<vec4<f32>, 8>',
    );
    const bytes = runAndCaptureUniformBytes(recipe, 'equirect', 256, 128);
    // 13 vec4-aligned slots (208 B) + 8*16 cardColors (128 B) + 8*16 cardConfigs (128 B) + 2*16 cardSoftness (32 B) = 496 B
    expect(bytes.byteLength).toBe(496);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    // _textureSize at offset 0
    expect(view.getFloat32(0, true)).toBe(256);
    expect(view.getFloat32(4, true)).toBe(128);
    // cardMeta at offset 192
    expect(view.getFloat32(192, true)).toBe(8);
    // cardColors[0] at offset 208
    expect(view.getFloat32(208, true)).toBeCloseTo(1.0, 5);
    expect(view.getFloat32(212, true)).toBeCloseTo(0.9, 5);
    expect(view.getFloat32(216, true)).toBeCloseTo(0.8, 5);
    expect(view.getFloat32(220, true)).toBeCloseTo(9.5, 5);
    // cardColors[1] (negative-fill flag) at offset 224
    expect(view.getFloat32(236, true)).toBeCloseTo(-0.75, 5);
    // cardColors[7] at offset 208 + 7 * 16 = 320
    expect(view.getFloat32(320, true)).toBeCloseTo(0.25, 5);
    expect(view.getFloat32(324, true)).toBeCloseTo(0.5, 5);
    expect(view.getFloat32(328, true)).toBeCloseTo(1.0, 5);
    expect(view.getFloat32(332, true)).toBeCloseTo(3.25, 5);
    // cardConfigs[0] at offset 336
    expect(view.getFloat32(336, true)).toBeCloseTo(1.1, 5);
    expect(view.getFloat32(340, true)).toBeCloseTo(0.2, 5);
    expect(view.getFloat32(344, true)).toBeCloseTo(0.15, 5);
    expect(view.getFloat32(348, true)).toBeCloseTo(0.65, 5);
    // cardConfigs[7] at offset 336 + 7 * 16 = 448
    expect(view.getFloat32(448, true)).toBeCloseTo(-2.5, 5);
    expect(view.getFloat32(460, true)).toBeCloseTo(0.45, 5);
    // cardSoftness[0] at offset 464, cardSoftness[1].w (card 7) at offset 492
    expect(view.getFloat32(464, true)).toBeCloseTo(0.04, 5);
    expect(view.getFloat32(468, true)).toBeCloseTo(0.06, 5);
    expect(view.getFloat32(492, true)).toBeCloseTo(0.09, 5);
  });

  it('zero-fills omitted trailing elements and supports vec4<u32> arrays in inline WGSL structs', () => {
    const recipe: TextureGeneratorAsset = {
      kind: 'texture-generator',
      values: {
        weights: [0.5, 1.5, 2.5, 3.5],
        masks: [1, 2, 3, 4, 5, 6, 7, 8],
      },
      inputs: {},
      outputs: {
        out: {
          shape: { viewDimension: '2d', extent: { width: 64, height: 32 } },
          format: 'rgba8unorm',
          colorSpace: 'linear',
          mips: { kind: 'none' },
        },
      },
      transient: {},
      passes: [
        {
          kind: 'raster',
          program: {
            module: 'test::array-inline',
            fragmentEntry: 'fs_main',
            wgsl: /* wgsl */ `
              struct TestArrParams {
                _textureSize : vec2<f32>,
                weights : array<vec4<f32>, 3>,
                masks : array<vec4<u32>, 2>,
              };
              @group(0) @binding(0) var<uniform> p : TestArrParams;
              @fragment fn fs_main(@builtin(position) pos : vec4<f32>) -> @location(0) vec4<f32> {
                let s = p.weights[0] + vec4<f32>(f32(p.masks[1].w));
                return s / max(p._textureSize.x, 1.0);
              }
            `,
          },
          reads: {},
          writes: ['out'],
        },
      ],
    };

    const bytes = runAndCaptureUniformBytes(recipe, 'out', 64, 32);
    // _textureSize (0..8) -> aligned to 16 -> weights (16..64) -> masks (64..96)
    expect(bytes.byteLength).toBe(96);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getFloat32(0, true)).toBe(64);
    expect(view.getFloat32(4, true)).toBe(32);
    expect(view.getFloat32(16, true)).toBeCloseTo(0.5, 5);
    expect(view.getFloat32(28, true)).toBeCloseTo(3.5, 5);
    // Unspecified trailing weights[1..2] are zero-filled
    expect(view.getFloat32(32, true)).toBe(0);
    expect(view.getFloat32(60, true)).toBe(0);
    // masks[0..1] as uint32
    expect(view.getUint32(64, true)).toBe(1);
    expect(view.getUint32(80, true)).toBe(5);
    expect(view.getUint32(92, true)).toBe(8);
  });
});
