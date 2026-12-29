import { bindReceivedAsset } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import {
  kernelErr,
  ok,
  type RenderQualityBudgets,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { constantVolume } from '../../../../runtime/src/__tests__/helpers/volume-material';
import { VolumetricCloudLayer, VolumetricCloudRendering } from '../component';
import { extractStandardCloudLayer } from '../extract';
import type { CloudKernelFeatureHandle, CloudKernelLayer } from '../kernel-types';
import { type CloudSyncHostAdapter, EcsCloudSync } from '../syncer/cloud-sync';

function harness() {
  let installs = 0,
    textureReads = 0;
  let texture: TextureId | undefined;
  let layer: CloudKernelLayer | undefined;
  const toggles: string[] = [];
  const sync = new EcsCloudSync();
  const host: CloudSyncHostAdapter = {
    enableLayer() {
      installs++;
      return ok({
        feature: { name: 'cloud' },
        shadowFeature: { name: 'shadow' },
        setLayer(next: CloudKernelLayer | undefined) {
          layer = next;
          return ok(undefined);
        },
        requiresShadowPass: () => false,
        inspect: () => undefined,
      } as unknown as CloudKernelFeatureHandle);
    },
    resolveTexture() {
      textureReads++;
      return texture;
    },
    setFeatureEnabled(name, on) {
      toggles.push(`${name}:${on}`);
      return true;
    },
  };
  return {
    host,
    sync,
    toggles,
    setTexture: (id: number) => {
      texture = id as TextureId;
    },
    layer: () => layer,
    counts: () => [installs, textureReads],
  };
}

describe('active ECS volume extraction', () => {
  it('keeps opted-out scenes empty and reports invalid material and parameter inputs', () => {
    const world = new World();
    const { host, sync, counts } = harness();
    sync.sync(world, host, [], undefined);
    expect(counts()).toEqual([0, 0]);
    const e = world
      .spawn({ component: VolumetricCloudLayer, data: { thicknessMeters: 10 } })
      .unwrap();
    sync.sync(world, host, [], undefined);
    expect(sync.status().issue).toMatchObject({
      kind: 'invalid-layer',
      error: { detail: { field: 'thicknessMeters' } },
    });
    world.set(e, VolumetricCloudLayer, { thicknessMeters: 1200 }).unwrap();
    sync.sync(world, host, [], undefined);
    expect(sync.status().issue).toMatchObject({
      kind: 'invalid-layer',
      error: { detail: { field: 'material' } },
    });
    expect(counts()).toEqual([0, 0]);
  });
  it('adopts the cooked medium, waits for the atlas, and releases the layer on disable', async () => {
    const { assets, material } = await constantVolume(0.003);
    const world = new World({ assets });
    const noise = assets
      .create({
        kind: 'texture',
        colorSpace: 'linear',
        format: 'r8unorm',
        shape: { viewDimension: '2d', extent: { width: 128, height: 1025 } },
        mips: { kind: 'none' },
        data: new Uint8Array(128 * 1025),
      })
      .unwrap();
    const guid = '019a50a5-0000-7000-8000-000000000017';
    bindReceivedAsset(assets, noise, guid, 'texture');
    const e = world
      .spawn(
        { component: VolumetricCloudLayer, data: { material, viewSampleCountScale: 1.05 } },
        { component: VolumetricCloudRendering, data: { blueNoise: noise, timeSeconds: 12 } },
      )
      .unwrap();
    const { host, sync, layer, counts, setTexture, toggles } = harness();
    const draw = (tier: 0 | 1 | 3) =>
      sync.sync(world, host, [], undefined, {
        cloudTier: tier,
        cloudSampleScale: 1,
        cloudShadowSamples: 0,
      } as RenderQualityBudgets);
    draw(0);
    expect(counts()).toEqual([0, 0]);
    draw(3);
    expect(sync.status().issue).toEqual({ kind: 'texture-pending', role: 'blueNoise' });
    expect(counts()).toEqual([0, 1]);
    setTexture(21);
    draw(3);
    expect(layer()).toMatchObject({
      owner: e,
      blueNoise: 21,
      blueNoiseAtlas: { guid, size: [128, 1025], slices: 8, mip: 0 },
      rendering: { distanceToMaxSamplesMeters: 15000, timeSeconds: 12 },
      material: { values: { extinction: 0.003 } },
    });
    draw(1);
    expect(layer()?.rendering.distanceToMaxSamplesMeters).toBe(25000);
    expect(counts()).toEqual([1, 3]);
    for (const [requested, effective] of [
      [0, 0.01],
      [0.001, 0.01],
      [7500, 7500],
      [-1, 25000],
    ] as const) {
      world.set(e, VolumetricCloudRendering, { distanceToMaxSamplesMeters: requested }).unwrap();
      draw(1);
      expect(layer()?.rendering.distanceToMaxSamplesMeters).toBe(effective);
      expect(world.get(e, VolumetricCloudRendering).unwrap().distanceToMaxSamplesMeters).toBe(
        Math.fround(requested),
      );
    }
    world.set(e, VolumetricCloudRendering, { distanceToMaxSamplesMeters: -0.5 }).unwrap();
    expect(extractStandardCloudLayer(world).ok).toBe(false);
    world.set(e, VolumetricCloudRendering, { distanceToMaxSamplesMeters: -1 }).unwrap();
    draw(0);
    expect(layer()).toBeUndefined();
    draw(3);
    world.set(e, VolumetricCloudLayer, { enabled: false }).unwrap();
    draw(3);
    expect(layer()).toBeUndefined();
    expect(toggles).toEqual(['cloud:true', 'cloud:false', 'cloud:true', 'cloud:false']);
  });
  it('rejects non-scalar blue noise and retries a failed feature registration without a fake ready state', async () => {
    const { assets, material } = await constantVolume(0.003);
    const world = new World({ assets });
    const id = world.spawn({ component: VolumetricCloudLayer, data: { material } }).unwrap();
    const { host, sync } = harness();
    sync.sync(
      world,
      {
        ...host,
        enableLayer: () => kernelErr('kernel-budget-exceeded', 'test', 'budget', 'retry'),
      },
      [],
      undefined,
    );
    expect(sync.status()).toMatchObject({ active: false, issue: { kind: 'feature-failed' } });
    sync.sync(world, host, [], undefined);
    expect(sync.status().active).toBe(true);
    const texture = assets
      .create({
        kind: 'texture',
        colorSpace: 'linear',
        format: 'rgba8unorm',
        shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
        mips: { kind: 'none' },
        data: new Uint8Array(16),
      })
      .unwrap();
    world
      .addComponent(id, { component: VolumetricCloudRendering, data: { blueNoise: texture } })
      .unwrap();
    const bad = extractStandardCloudLayer(world);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.detail).toMatchObject({ field: 'blueNoise' });
  });
});
