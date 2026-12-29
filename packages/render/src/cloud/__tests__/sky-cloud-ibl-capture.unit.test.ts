import {
  type BindingSetBuilder,
  type BindingSetId,
  type KernelAssetApi,
  type KernelGraphFrameResources,
  type KernelGraphTextureHandle,
  type KernelPipelineTargets,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  ok,
  type ShaderProgramId,
  TemporalHistoryPool,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { ensureReady } from '@forgeax/engine-render-wasm';
import { describe, expect, it } from 'vitest';
import { createCloudKernelFeature } from '../kernel-feature';
import { cloudCaps, cloudFrame, volumeLayer } from './volume.fixture';

function scene() {
  let next = 1;
  const textures = new Set<number>();
  const programs = new Map<number, string>();
  const assets = {
    createTexture: () => {
      textures.add(next);
      return ok(next++ as TextureId);
    },
    destroyTexture: (id: number) => {
      expect(textures.delete(id)).toBe(true);
    },
    registerShaderProgram: (program: { code: string }) => {
      programs.set(next, program.code);
      return ok(next++ as ShaderProgramId);
    },
    destroyShaderProgram: (id: number) => programs.delete(id),
  } as unknown as KernelAssetApi;
  const historyPool = new TemporalHistoryPool(assets);
  const feature = createCloudKernelFeature(assets, {
    capabilities: cloudCaps,
    historyPool,
  }).unwrap();
  return { feature, textures, programs, historyPool };
}

describe('physical sky cloud probe', () => {
  it('binds the selected medium, capture location and exposure, and publishes only submitted work', async () => {
    const { feature, programs } = scene();
    const wasm = await ensureReady();
    const layer = volumeLayer();
    const sky = feature.skyCapture;
    expect(sky.getSignature()).toBeUndefined();
    feature.setLayer(layer).unwrap();
    const signature = sky.getSignature([0, 0, 0]);
    expect(signature).toBeTruthy();
    // The capture follows the Skylight entity independently of the main eye.
    expect(sky.getSignature([123456, 45678, 1])).toBe(signature);
    const uniforms: Float32Array[] = [];
    const slots = new Set<number>();
    const set = {
      bindUniformSlice(binding: number) {
        slots.add(binding);
        return this;
      },
      bindTexture(binding: number) {
        slots.add(binding);
        return this;
      },
      bindSampler(binding: number) {
        slots.add(binding);
        return this;
      },
      finish() {
        return 1 as BindingSetId;
      },
    } as unknown as BindingSetBuilder;
    const resources = {
      writeUniform(bytes: ArrayBufferView) {
        const offset = uniforms.length;
        uniforms.push(
          new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4).slice(),
        );
        return { offset, length: bytes.byteLength };
      },
      beginBindingSet: () => set,
      bindTexture: (_: BindingSetBuilder, binding: number) => slots.add(binding),
    } as unknown as KernelGraphFrameResources;
    const tex = {} as KernelGraphTextureHandle;
    const targets = {
      extras: {
        atmosphere: {
          transmittance: tex,
          multipleScattering: tex,
          distantSkyLight: tex,
          supportsCompute: true,
          isFastAerialPerspective: () => true,
          hasAerialPerspective: () => true,
          packViewUniform: () => {},
        },
        'atmo-ibl-aerial': tex,
      },
    } as unknown as KernelPipelineTargets;
    const shader = sky.compile?.(targets).unwrap();
    const prepare = (face: number) =>
      sky.prepare(cloudFrame(), resources, {
        shader,
        position: [1200, 25, 50],
        size: 32,
        face,
        targets,
        planetRadiusMeters: 6360000,
        atmosphereHeightMeters: 60000,
        transmittance: tex,
        multipleScattering: tex,
        distantSkyLight: tex,
        aerialPerspective: tex,
      });
    const first = prepare(0);
    expect(first).toBeDefined();
    expect([...slots].sort((a, b) => a - b)).toEqual([0, 10, 11, 12, 13, 16, 17, 32]);
    expect(Array.from(uniforms[0]?.subarray(48, 51) ?? [])).toEqual([1200, 25, 50]);
    expect(uniforms[0]?.[120]).toBe(1 / 256);
    const source = programs.get(Number(first?.shader)) ?? '';
    wasm.validate(wasm.parse(source)).free();
    feature.feature.onFrameDiscarded?.();
    expect(feature.inspect().lighting.captureFaces).toEqual([]);
    prepare(2);
    prepare(3);
    feature.feature.onFrameSubmitted?.();
    expect(feature.inspect().lighting.captureFaces).toEqual([2, 3]);
    expect(programs.size).toBe(1);
    feature.setLayer({ ...layer, renderInMainPass: false }).unwrap();
    prepare(0);
    sky.settleCapture?.(false);
    expect(feature.inspect().lighting.captureFaces).toEqual([2, 3]);
    prepare(4);
    sky.settleCapture?.(true);
    expect(feature.inspect().lighting.captureFaces).toEqual([4]);
    feature.setLayer({ ...layer, visibleInRealTimeSkyCaptures: false }).unwrap();
    expect(prepare(4)).toBeUndefined();
    feature.setLayer(undefined).unwrap();
    expect(programs.size).toBe(0);
    feature.dispose();
  });

  it('shares two projected maps with surface shading, keeps SkyAO separate, and frees every allocation', async () => {
    const { feature, programs, textures, historyPool } = scene();
    const layer = volumeLayer(
      { advanced: true, raymarchShadow: false },
      { shadowTemporalNewFrameWeight: 0.3 },
    );
    const shadow = {
      strength: 1,
      extentMeters: 150000,
      resolution: 256,
      sampleScale: 1,
      biasMeters: 0,
      surfaceStrength: 0.8,
      atmosphereStrength: 0.4,
      aperture: 0.05,
    };
    const sun = {
      index: 0 as const,
      direction: [0, 1, 0] as const,
      outer: [1, 1, 1] as const,
      ground: [1, 1, 1] as const,
      scattered: [1, 1, 1] as const,
      shadow,
      opaqueShadow: false,
    };
    const second = {
      ...sun,
      index: 1 as const,
      direction: [1, 0, 0] as const,
      shadow: { ...shadow, resolution: 512 },
    };
    feature
      .setLayer({
        ...layer,
        lighting: { ...layer.lighting, sun: [sun, second], ambientOcclusion: shadow },
      })
      .unwrap();
    expect(feature.requiresShadowPass()).toBe(true);
    const surface = feature.surfaceShadow([0, 0, 0]);
    expect(surface?.second?.directionToLight).toEqual(sun.direction);
    expect(surface?.strength).toBe(0.8);
    expect(feature.atmosphereShadow([0, 0, 0])?.strength).toBe(0.4);
    const passes: string[] = [];
    const add = (label: string) => {
      passes.push(label);
      return ok(undefined);
    };
    const targets = {
      extras: {} as Record<string, KernelGraphTextureHandle>,
      setExtra(key: string, handle: KernelGraphTextureHandle) {
        this.extras[key] = handle;
      },
    };
    const texture = (name: string) => ok({ name });
    const graph = {
      importTexture: texture,
      createTexture: texture,
      addRasterPass: add,
      addComputePass: add,
      addCopyTexturePass: add,
    } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
    feature.shadowFeature.install(graph, targets as unknown as KernelPipelineTargets).unwrap();
    expect(passes.filter((p) => p.endsWith('-trace'))).toHaveLength(3);
    expect(passes.filter((p) => p.includes('-temporal-'))).toHaveLength(2);
    expect(passes.filter((p) => p.includes('copy-'))).toHaveLength(2);
    expect(passes).toContain('cloud-sky-ao-hemisphere-1');
    const wasm = await ensureReady();
    for (const code of programs.values()) wasm.validate(wasm.parse(code)).free();
    feature.setLayer(layer).unwrap();
    expect(feature.requiresShadowPass()).toBe(false);
    expect(feature.surfaceShadow([0, 0, 0])).toBeUndefined();
    expect(textures.size).toBe(0);
    feature.dispose();
    historyPool.dispose();
  });
});
