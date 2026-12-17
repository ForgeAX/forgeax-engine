// Unit tests for `#203` Kernel GPU parity items:
//   1. EcsReflectionSync mipmap allocation, postMipGenTextureIds, mirror-origin fog flags & fog forwarding.
//   2. DirectionalLight shadowBias/normalBias/shadowFilter/shadowBiasMode extraction.
//   3. EcsAssetSync nearest-sampler forwarding for forgeax::sprite + SpriteRegionOverride variants.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  type KernelResourceKey,
  type KernelSamplerDesc,
  type KernelSceneSource,
  type KernelStandardMaterialInput,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  ok,
  type PlanarReflectionRuntimeParams,
  type SamplerId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { DirectionalShadowFilterValue } from '../../components/directional-shadow-filter';
import { PlanarReflection } from '../../components/planar-reflection';
import { samplerContribution } from '../../index';
import { EcsAssetSync } from '../ecs-asset-sync';
import { extractWorldViewToKernel } from '../ecs-extract';
import {
  EcsReflectionSync,
  type ReflectionCaptureFrameContext,
  type ReflectionHostAdapter,
} from '../ecs-reflection-sync';

describe('Kernel parity unit checks: planar reflection mips/fog, shadow bias/filter, sprite sampler', () => {
  it('allocates planar mipmaps, sets fogStartsAtMirror + clip plane, and forwards fog to feature', () => {
    const world = new World();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 1, 0]) } },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 6, aspect: 1, near: 0.1, far: 100 }),
        },
        {
          component: PlanarReflection,
          data: { resolutionScale: 1, generateMipmaps: true, clipBias: 0.002 },
        },
      )
      .unwrap();

    let nextTexId = 10;
    const createdTextures: Array<{
      width: number;
      height: number;
      mipLevelCount?: number | undefined;
    }> = [];
    const assets = {
      createTexture(desc: { width: number; height: number; mipLevelCount?: number }) {
        createdTextures.push({
          width: desc.width,
          height: desc.height,
          mipLevelCount: desc.mipLevelCount,
        });
        return ok(nextTexId++ as TextureId);
      },
      destroyTexture() {},
    } as unknown as KernelAssetApi & KernelOwnedAssetApi;

    let lastCapture: Parameters<ReflectionHostAdapter['renderCaptureView']>[0] | undefined;
    let lastPlanarParams: PlanarReflectionRuntimeParams | undefined;
    let inlineBindingActive = false;
    const host: ReflectionHostAdapter = {
      hdrFormat: 'rgba16float',
      enablePlanarReflection() {
        return ok({
          feature: {
            name: 'kernel.planar-reflection',
            stage: 'after-opaque',
            enabled: true,
            install: () => ok(undefined),
          },
          featureName: 'kernel.planar-reflection',
          setReflection(p) {
            lastPlanarParams = p;
          },
          setInlineBinding(active) {
            inlineBindingActive = active;
          },
          isInlineBindingActive() {
            return inlineBindingActive;
          },
          dispose() {},
        });
      },
      setFeatureEnabled: () => true,
      renderCaptureView(input) {
        lastCapture = input;
        return ok({ frameId: 1 });
      },
      readbackTicket: async () =>
        ok({ ticketId: 0, width: 1, height: 1, pixels: new Uint8Array() }),
    };

    const view = kernelMat4LookAt([0, 1, 0], [0, -0.05, -12], [0, 1, 0], new Float32Array(16));
    const proj = kernelMat4Perspective(Math.PI / 6, 1, 0.1, 100, new Float32Array(16));
    const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
    const fog = {
      mode: 'exp' as const,
      color: [0, 0, 1] as const,
      density: 0.08,
      heightFalloff: 0.8,
      maxOpacity: 1,
    };
    const ctx: ReflectionCaptureFrameContext = {
      width: 128,
      height: 128,
      camera: { position: [0, 1, 0], view, proj, viewProj, exposure: 1.5 },
      lights: [],
      fog,
      envBinding: {},
      frameNumber: 0,
    };

    const sync = new EcsReflectionSync();
    sync.sync(world, assets, host, ctx);

    expect(createdTextures).toHaveLength(1);
    expect(createdTextures[0]).toEqual({ width: 128, height: 128, mipLevelCount: 8 });
    expect(lastCapture?.camera.fogStartsAtMirror).toBe(true);
    expect(lastCapture?.camera.clippingPlane?.[0]).toBeCloseTo(0, 5);
    expect(lastCapture?.camera.clippingPlane?.[1]).toBeCloseTo(1, 5);
    expect(lastCapture?.camera.clippingPlane?.[2]).toBeCloseTo(0, 5);
    expect(lastCapture?.camera.clippingPlane?.[3]).toBeCloseTo(-0.002, 5);
    expect(lastCapture?.postMipGenTextureIds).toEqual([10]);
    expect(lastPlanarParams?.mipLevelCount).toBe(8);
    expect(lastPlanarParams?.fog).toEqual(fog);
    expect(lastPlanarParams?.exposure).toBe(1.5);
  });

  it('extracts DirectionalLight depthBias, normalBias, shadowFilter, and shadowBiasMode', () => {
    const world = new World();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [-0.94, -0.34, 0],
          intensity: 3,
          castShadow: true,
          cascadeCount: 4,
          shadowDistance: 40,
          normalBias: 0.05,
          depthBias: 0.00001,
          shadowFilter: DirectionalShadowFilterValue.pcf5,
          shadowBiasMode: 0,
        },
      })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 5, 0]) } },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 12, aspect: 1, near: 0.1, far: 80 }),
        },
      )
      .unwrap();

    const view = extractWorldViewToKernel(world, { width: 192, height: 192 });
    const dir = view.lights[0];
    expect(dir?.shadowBias).toBeCloseTo(0.00001, 7);
    expect(dir?.shadowNormalBias).toBeCloseTo(0.05, 5);
    expect(dir?.shadowFilter).toBe(DirectionalShadowFilterValue.pcf5);
    expect(dir?.shadowBiasMode).toBe('receiverPlane');
  });

  it('forwards explicit nearest samplerKey on forgeax::sprite and SpriteRegionOverride variants', () => {
    const assets = new AssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });
    const atlas = assets
      .create({
        kind: 'texture',
        format: 'rgba8unorm',
        colorSpace: 'linear',
        shape: { viewDimension: '2d', extent: { width: 2, height: 1 } },
        mips: { kind: 'none' },
        data: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]),
      })
      .unwrap();
    const sampler = assets
      .create({
        kind: 'sampler',
        minFilter: 'nearest',
        magFilter: 'nearest',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
      })
      .unwrap();
    const spriteMat = assets
      .create({
        kind: 'material',
        passes: [{ name: 'Forward', program: { module: 'forgeax::sprite' } }],
        values: {
          colorTint: [1, 1, 1, 1],
          region: [0, 0, 0.5, 1],
          baseColorTexture: { texture: atlas, sampler },
        },
      })
      .unwrap();

    const samplers = new Map<KernelResourceKey, KernelSamplerDesc>();
    const materials = new Map<KernelResourceKey, KernelStandardMaterialInput>();
    const mockSource = {
      ensureTexture: () => ok(1 as TextureId),
      removeTexture() {},
      ensureSampler(key: KernelResourceKey, desc: KernelSamplerDesc) {
        samplers.set(key, desc);
        return ok(1 as SamplerId);
      },
      removeSampler() {},
      ensureMaterial(input: KernelStandardMaterialInput) {
        materials.set(input.key, input);
        return ok(1);
      },
      removeMaterial() {},
    } as unknown as KernelSceneSource;

    const assetSync = new EcsAssetSync(mockSource);
    assetSync.ensureMaterial(world, spriteMat);
    const variantKey = assetSync.ensureSpriteRegionMaterial(Number(spriteMat), [0.5, 0, 0.5, 1]);

    const expectedSamplerKey = `sampler:${Number(sampler)}`;
    expect(samplers.get(expectedSamplerKey)).toEqual({
      minFilter: 'nearest',
      magFilter: 'nearest',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    expect(materials.get(Number(spriteMat))?.samplerKey).toBe(expectedSamplerKey);
    expect(variantKey).toBeDefined();
    expect(materials.get(variantKey as KernelResourceKey)?.samplerKey).toBe(expectedSamplerKey);
  });
});
