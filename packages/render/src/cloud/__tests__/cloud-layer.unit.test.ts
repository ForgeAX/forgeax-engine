import { World } from '@forgeax/engine-ecs';
import type { CloudCapabilities } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { VolumetricCloudLayer, VolumetricCloudRendering } from '../component';
import { activeCloudOwner, extractStandardCloudLayer } from '../extract';
import { cloudRasterReason, cloudRayBudget } from '../tracing/policy';
import { cloudPixelOffset, cloudViewLayout } from '../tracing/view';

describe('volume component and view policy', () => {
  it('reads the native layer and policy defaults in meters', () => {
    const world = new World();
    const entity = world
      .spawn(
        { component: VolumetricCloudLayer, data: {} },
        { component: VolumetricCloudRendering, data: {} },
      )
      .unwrap();
    const layer = world.get(entity, VolumetricCloudLayer).unwrap();
    expect(layer).toMatchObject({
      bottomMeters: 5000,
      thicknessMeters: 10000,
      traceLimitMeters: 50000,
      shadowDistanceMeters: 15000,
      planetRadiusMeters: 6360000,
      entryLimitMeters: 350000,
      holdout: false,
      renderInMainPass: true,
      visibleInRealTimeSkyCaptures: true,
    });
    expect(layer.groundAlbedo[0]).toBeCloseTo(0.40197778, 6);
    const policy = world.get(entity, VolumetricCloudRendering).unwrap();
    expect(policy).toMatchObject({
      mode: 0,
      upsamplingMode: 4,
      sampleMinCount: 2,
      viewRaySampleMaxCount: 768,
      shadowViewRaySampleMaxCount: 80,
      applyFogLate: true,
      disableCompute: false,
      emptySpaceSkipping: false,
    });
    // A missing material must not switch to unrelated procedural noise.
    expect(extractStandardCloudLayer(world).ok).toBe(false);
  });

  it('restores the last active scene proxy after removal and respects reactivation', () => {
    const world = new World();
    const spawn = () => world.spawn({ component: VolumetricCloudLayer, data: {} }).unwrap();
    expect(activeCloudOwner(world)).toBeUndefined();
    const a = spawn();
    const b = spawn();
    expect(activeCloudOwner(world)).toBe(b);
    world.addComponent(a, { component: VolumetricCloudRendering, data: {} }).unwrap();
    world.set(a, VolumetricCloudLayer, { bottomMeters: 2200 }).unwrap();
    expect(activeCloudOwner(world)).toBe(b);
    world.set(a, VolumetricCloudLayer, { enabled: false }).unwrap();
    expect(activeCloudOwner(world)).toBe(b);
    world.set(a, VolumetricCloudLayer, { enabled: true }).unwrap();
    expect(activeCloudOwner(world)).toBe(a);
    world.despawn(a).unwrap();
    expect(activeCloudOwner(world)).toBe(b);
    world.despawn(b).unwrap();
    expect(activeCloudOwner(world)).toBeUndefined();
    const replacement = spawn();
    expect(activeCloudOwner(world)).toBe(replacement);
  });

  it.each([
    ['X0', 1, 1, 96, 10],
    ['X1', 0.65, 0.55, 62, 5],
    ['X2', 1.05, 0.4, 100, 4],
    ['X3', 0.8, 0.75, 76, 7],
    ['X4', 0.8, 0.75, 76, 7],
  ] as const)('uses the shader integer field conversion for %s after all multipliers', (_, view, shadow, v, s) => {
    const layer = {
      viewSampleCountScale: view,
      shadowViewSampleCountScale: shadow,
      reflectionViewSampleCountScale: 0.5,
      shadowReflectionViewSampleCountScale: 0.5,
    };
    const render = {
      viewRaySampleMaxCount: 768,
      shadowViewRaySampleMaxCount: 80,
      reflectionRaySampleMaxCount: 16,
      shadowReflectionRaySampleMaxCount: 6,
    };
    expect(cloudRayBudget(layer, render, false)).toEqual({
      sampleCountMax: v,
      shadowSampleCountMax: s,
    });
    expect(cloudRayBudget(layer, render, true)).toEqual({
      sampleCountMax: 16,
      shadowSampleCountMax: 5,
    });
    expect(
      cloudRayBudget({ ...layer, viewSampleCountScale: 10 }, render, false).sampleCountMax,
    ).toBe(768);
  });

  it('uses real typed storage load support and excludes multisampled scenes', () => {
    const caps: CloudCapabilities = {
      compute: true,
      storageTexture: true,
      rgba16floatStorageLoad: true,
      rg16floatStorageLoad: true,
      rg16floatRenderable: true,
      rgba16floatRenderable: true,
      maxColorAttachments: 4,
      depthTextureLoad: true,
    };
    expect(cloudRasterReason(caps, false, 1, false)).toBeUndefined();
    expect(cloudRasterReason(caps, false, 4, false)).toBe('msaa');
    expect(cloudRasterReason(caps, true, 1, false)).toBe('disabled-compute');
    expect(cloudRasterReason({ ...caps, rg16floatStorageLoad: false }, false, 1, false)).toBe(
      'no-rg16float-storage-load',
    );
    expect(cloudRasterReason({ ...caps, rgba16floatStorageLoad: false }, false, 1, false)).toBe(
      'no-rgba16float-storage-load',
    );
    expect(cloudRasterReason({ ...caps, compute: false }, false, 1, false)).toBe('no-compute');
    expect(cloudRasterReason(caps, false, 1, true)).toBe('direct-composite');
  });

  it('rounds the two grids independently at odd resolutions and forces depth tests in modes 2 and 3', () => {
    const grid = (mode: number, scale = 1, direct = false) =>
      cloudViewLayout(
        [1287, 724],
        { mode, scale, upsamplingMode: 4, volumetricRenderTarget: true },
        direct,
      );
    expect(grid(0)).toMatchObject({
      trace: [322, 181],
      reconstruct: [644, 362],
      upsamplingMode: 4,
    });
    expect(grid(0, 0.25)).toEqual(grid(0));
    expect(grid(1)).toMatchObject({ trace: [644, 362], reconstruct: undefined, upsamplingMode: 4 });
    expect(grid(2)).toMatchObject({
      trace: [322, 181],
      reconstruct: [1287, 724],
      upsamplingMode: 2,
    });
    expect(grid(2, 0.5)).toMatchObject({
      trace: [161, 91],
      reconstruct: [644, 362],
      fullFactor: 8,
    });
    // A float32 0.4 converts back to exactly 2.5 in UE before integer rounding.
    expect(grid(2, Math.fround(0.4))).toMatchObject({
      trace: [129, 73],
      reconstruct: [515, 290],
      fullFactor: 12,
    });
    expect(grid(3)).toMatchObject({
      trace: [1287, 724],
      reconstruct: undefined,
      upsamplingMode: 2,
    });
    expect(grid(0, 1, true)).toMatchObject({
      trace: [1287, 724],
      mode: 'direct',
      reconstruct: undefined,
    });
  });

  it('covers a complete jitter pattern exactly once, with no jitter for direct modes', () => {
    const sequence = (mode: number, n: number) =>
      Array.from({ length: n }, (_, i) => cloudPixelOffset(mode, i));
    expect(sequence(0, 5)).toEqual([
      [0, 1],
      [1, 1],
      [1, 0],
      [0, 0],
      [0, 1],
    ]);
    expect(sequence(2, 16).map(([x, y]) => x + 4 * y)).toEqual([
      8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5, 0,
    ]);
    expect(sequence(1, 3)).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
    expect(sequence(3, 3)).toEqual(sequence(1, 3));
  });
});
