import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh, packInterleavedVertexAttributes } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import {
  Camera,
  CapsuleShadow,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Instances,
  MeshFilter,
  MeshRenderer,
  PointLightShadow,
  perspective,
  SpotLight,
  setRenderAblation,
  TONEMAP_ACES_FILMIC,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

function makeSceneWorld(assets?: AssetRegistry): World {
  const world = new World(assets === undefined ? undefined : { assets });
  registerPropagateTransforms(world);
  world.spawn(
    { component: Transform, data: { pos: [0, 1, 5] } },
    {
      component: Camera,
      data: {
        ...perspective({ fov: Math.PI / 4, aspect: 1 }),
        tonemap: TONEMAP_ACES_FILMIC,
        antialias: 1, // fxaa
      },
    },
  );
  world.spawn({
    component: DirectionalLight,
    data: { direction: [-0.4, -0.7, -0.5], color: [1, 1, 1], intensity: 1.5, castShadow: true },
  });
  world.spawn(
    { component: Transform, data: { pos: [2, 3, 2] } },
    { component: SpotLight, data: { color: [1, 1, 1], intensity: 2, castShadow: true } },
  );
  world.spawn(
    { component: Transform, data: { pos: [-2, 2, 1] } },
    { component: PointLightShadow, data: {} },
  );
  world.spawn(
    { component: Transform, data: { pos: [0, 0, 0] } },
    { component: CapsuleShadow, data: {} },
  );
  world.spawn(
    { component: Transform, data: { pos: [1, 0, 0] } },
    { component: Visibility, data: { state: VisibilityStateValue.hidden } },
  );
  world.update(1 / 60);
  return world;
}

afterEach(() => {
  setRenderAblation(undefined);
});

describe('kernel compat renderer: inspection diagnostics and readback budgets', () => {
  it('tracks live texture-generator assets in inspect().textureGeneration', async () => {
    const assets = new AssetRegistry();
    assets.installDecoder({ kind: 'texture-generator' } as never, {
      async decode() {
        return ok({} as never);
      },
      prepare(value: unknown) {
        return ok(value as never);
      },
    });
    const created = await createKernelCompatRenderer(null, {
      assets,
      width: 64,
      height: 64,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { renderer } = created.value;
    try {
      const world = makeSceneWorld(assets);
      renderer.attach(world).unwrap();

      const before = renderer.inspect().textureGeneration;
      expect(before?.groups).toEqual([]);
      expect(before?.reservedBytes).toBe(0);

      const genHandle = assets
        .create({
          kind: 'texture-generator',
          guid: '01950000-0000-7000-8000-000000000001',
          outputs: {
            albedo: {
              shape: { viewDimension: '2d', extent: { width: 64, height: 64 } },
              format: 'rgba8unorm-srgb',
              colorSpace: 'srgb',
              mips: { kind: 'none' },
            },
          },
        } as never)
        .unwrap();

      const afterCreate = renderer.inspect().textureGeneration;
      expect(afterCreate?.groups.length).toBe(1);
      expect(afterCreate?.groups[0]).toMatchObject({
        guid: '01950000-0000-7000-8000-000000000001',
        world: String(world.identity),
        status: 'ready',
        hasAccepted: true,
      });
      expect(afterCreate?.reservedBytes).toBe(64 * 64 * 4);

      assets.release(genHandle).unwrap();
      const afterRelease = renderer.inspect().textureGeneration;
      expect(afterRelease?.groups).toEqual([]);
      expect(afterRelease?.reservedBytes).toBe(0);
    } finally {
      await renderer.dispose();
    }
  });

  it('enforces featureTextureReadbackBudgetBytes fail-closed and exposes captureReflectionFallbackReadback', async () => {
    await expect(
      createKernelCompatRenderer(null, {
        width: 32,
        height: 32,
        featureTextureReadbackBudgetBytes: -1,
      }),
    ).rejects.toThrow(RangeError);

    const world = makeSceneWorld();

    // Missing budget fails closed on feature-texture observe.
    const noBudgetHost = (
      await createKernelCompatRenderer(null, { width: 32, height: 32 })
    ).unwrap();
    const noBudgetLease = noBudgetHost.renderer.attach(world).unwrap();
    noBudgetHost.renderer.requestObservation?.(['feature-texture']).unwrap();
    const noBudgetReceipt = noBudgetHost.renderer
      .draw({ source: noBudgetLease, sampleTimeSeconds: 0.016 })
      .unwrap();
    const missingBudgetRes = await noBudgetHost.renderer.observe(noBudgetReceipt, {
      include: ['feature-texture'],
    });
    expect(missingBudgetRes.ok).toBe(false);
    if (!missingBudgetRes.ok) {
      expect(missingBudgetRes.error.code).toBe('feature-texture-readback-budget-exceeded');
    }
    expect(
      noBudgetHost.renderer.inspect().reflectionProbes?.reflectionFallbackReadback,
    ).toBeUndefined();
    await noBudgetHost.renderer.dispose();

    // Too-small budget fails closed with aggregate-profile-cap.
    const smallBudgetHost = (
      await createKernelCompatRenderer(null, {
        width: 32,
        height: 32,
        featureTextureReadbackBudgetBytes: 64,
      })
    ).unwrap();
    const smallLease = smallBudgetHost.renderer.attach(world).unwrap();
    smallBudgetHost.renderer.requestObservation?.(['feature-texture']).unwrap();
    const smallReceipt = smallBudgetHost.renderer
      .draw({ source: smallLease, sampleTimeSeconds: 0.016 })
      .unwrap();
    const exceededRes = await smallBudgetHost.renderer.observe(smallReceipt, {
      include: ['feature-texture'],
    });
    expect(exceededRes.ok).toBe(false);
    await smallBudgetHost.renderer.dispose();

    // Sufficient budget succeeds AND captureReflectionFallbackReadback populates readback receipt.
    const okHost = (
      await createKernelCompatRenderer(null, {
        width: 32,
        height: 32,
        featureTextureReadbackBudgetBytes: 64 * 1024,
        captureReflectionFallbackReadback: true,
      })
    ).unwrap();
    const okLease = okHost.renderer.attach(world).unwrap();
    okHost.renderer.requestObservation?.(['feature-texture']).unwrap();
    const okReceipt = okHost.renderer.draw({ source: okLease, sampleTimeSeconds: 0.016 }).unwrap();
    const okObs = await okHost.renderer.observe(okReceipt, {
      include: ['feature-texture', 'draws'],
    });
    expect(okObs.ok).toBe(true);
    if (okObs.ok) {
      const feat = okObs.value.observations?.find((o) => o.domain === 'feature-texture');
      expect(feat).toBeDefined();
      expect(feat?.metadata.frameId).toBe(okReceipt.frameId);
      expect(okObs.value.draws).toEqual({
        status: 'unavailable',
        reason: 'unsupported-lane',
        draws: [],
      });
    }
    const refl = okHost.renderer.inspect().reflectionProbes;
    expect(refl?.reflectionFallbackReadback).toBeDefined();
    expect(refl?.reflectionFallbackReadback?.readbackStatus).toBe('complete');
    expect(refl?.reflectionFallbackReadback?.readbackHash).toMatch(/^[0-9a-f]+$/);
    await okHost.renderer.dispose();
  });

  it('supports staticShadowBudgetBytes, shadowWorkload, renderAblation, renderScene, output, observation.antialias, and visibilityStats', async () => {
    await expect(
      createKernelCompatRenderer(null, {
        width: 64,
        height: 64,
        staticShadowBudgetBytes: -10,
      }),
    ).rejects.toThrow(RangeError);

    const created = await createKernelCompatRenderer(null, {
      width: 100,
      height: 80,
      renderPlugins: [standard3dBrowserPlugin()],
      staticShadowBudgetBytes: 16 * 1024 * 1024,
      shadowWorkload: true,
      renderAblation: { renderScale: 0.5 } as never,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { renderer, assets } = created.value;
    try {
      const world = makeSceneWorld(assets);
      const rawCube = createPrimitiveMesh('cube').unwrap();
      const posAttr = rawCube.attributes.position;
      const vCount = posAttr instanceof Float32Array ? posAttr.length / 3 : 24;
      const skinnedAttrs = {
        ...rawCube.attributes,
        skinIndex: new Uint16Array(vCount * 4),
        skinWeight: Float32Array.from({ length: vCount * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)),
      };
      const skinnedCube = assets
        .create({
          ...rawCube,
          attributes: skinnedAttrs,
          vertices: packInterleavedVertexAttributes(skinnedAttrs, vCount).unwrap().vertices,
        })
        .unwrap();
      const ibm = new Float32Array(16);
      ibm[0] = ibm[5] = ibm[10] = ibm[15] = 1;
      const skeleton = assets
        .create({
          kind: 'skeleton',
          jointCount: 1,
          inverseBindMatrices: ibm,
          bounds: new Float32Array([-0.5, -0.5, -0.5, 0.5, 0.5, 0.5]),
          shadowCapsules: {
            joints: new Uint16Array([0]),
            shapes: new Float32Array([0, -0.4, 0, 0, 0.4, 0, 0.25]),
          },
        })
        .unwrap();
      const joint = world.spawn({ component: Transform, data: { pos: [0, 0, 0] } }).unwrap();
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: skinnedCube } },
        { component: MeshRenderer, data: {} },
        { component: Skin, data: { skeleton, joints: new Uint32Array([joint]) } },
        { component: CapsuleShadow, data: {} },
      );
      world.update(1 / 60);
      const lease = renderer.attach(world).unwrap();
      const receipt = renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).unwrap();

      expect(receipt.shadowWorkload).toBeDefined();
      expect(receipt.shadowWorkload?.frameId).toBe(receipt.frameId);

      const info = renderer.inspect();
      expect(info.ablation?.renderScale).toBe(0.5);
      expect(info.shadowRaster?.passCount).toBe(
        info.shadowRaster?.views.filter((v) => v.cache === 'miss').length,
      );
      expect(info.shadowRaster?.views.some((v) => v.identity.layer === 'static')).toBe(true);
      expect(info.directionalShadow?.status).toBe('accepted');
      expect(info.directionalShadow?.cascadeCount).toBe(3);
      expect(info.directionalShadow?.writerPasses).toBe(3);
      expect(info.directionalShadow?.forwardReceiver).toEqual({
        mode: 'raw',
        reason: 'coverage',
      });
      expect(info.pointShadow).toEqual({
        status: 'ready',
        requested: 1,
        admitted: 1,
        shadowed: 1,
        shadowAtlasOccupancy: 1,
        shadowAtlasCapacity: 4,
      });
      expect(info.capsuleShadow?.capsuleCount).toBe(1);
      expect(info.frustumStats).toEqual({ total: 1, culled: 0 });
      expect(info.renderScene?.gpuDriven.submitted).toBe(true);
      expect(info.renderScene?.gpuDriven.cpuFallbackDrawItems).toBe(0);
      expect(info.renderScene?.frameCaches).toBeDefined();
      expect(info.output?.surfaceStorage).toBe('rgba8unorm');
      expect(info.output?.colorSpace).toEqual({
        status: 'applied',
        requested: 'srgb',
        effective: 'srgb',
      });
      expect(info.output?.displayEncoded).toBe(true);
      expect(info.observation?.antialias).toBe('fxaa');
      expect(info.visibilityStats?.explicitlyHidden).toBe(1);
    } finally {
      await renderer.dispose();
    }
  });

  it('reports deferred gpuOcclusion cameraCulled shadow instances while keeping forward and gpuOcclusion=false at zero', async () => {
    const world = makeSceneWorld();
    // Spawn 2 instances: one in front of camera (0, 1, 0) and one behind camera (0, 1, 20).
    const transforms = new Float32Array(32);
    transforms[0] = 1;
    transforms[5] = 1;
    transforms[10] = 1;
    transforms[15] = 1;
    transforms[13] = 1;
    transforms[16] = 1;
    transforms[21] = 1;
    transforms[26] = 1;
    transforms[31] = 1;
    transforms[29] = 1;
    transforms[30] = 20;
    world.spawn({ component: Instances, data: { transforms } }).unwrap();
    world.update(1 / 60).unwrap();

    const checkMode = async (renderPath: 'forward' | 'deferred', gpuOcclusion: boolean) => {
      const host = (
        await createKernelCompatRenderer(null, {
          width: 64,
          height: 64,
          renderPlugins: [standard3dBrowserPlugin()],
          standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath, gpuOcclusion },
        })
      ).unwrap();
      try {
        const lease = host.renderer.attach(world).unwrap();
        host.renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).unwrap();
        const views = host.renderer.inspect().shadowRaster?.views ?? [];
        return views.reduce((sum, view) => sum + (view.cameraCulled ?? 0), 0);
      } finally {
        await host.renderer.dispose();
      }
    };

    expect(await checkMode('deferred', true)).toBeGreaterThan(0);
    expect(await checkMode('deferred', false)).toBe(0);
    expect(await checkMode('forward', true)).toBe(0);
  });

  it('deduplicates concurrent dispose() promises and exposes ssr, meshMaterialBindings, and recoveryEvidence', async () => {
    const host = (
      await createKernelCompatRenderer(null, {
        width: 64,
        height: 64,
      })
    ).unwrap();
    const inspection = host.renderer.inspect();
    expect(inspection).toHaveProperty('ssr');
    expect(inspection).toHaveProperty('meshMaterialBindings');
    expect(inspection).toHaveProperty('recoveryEvidence');
    expect(inspection.dynamicGeometry).toMatchObject({ maxMeshBytes: 64 * 1024 * 1024 });

    const firstDisposal = host.renderer.dispose();
    expect(host.renderer.dispose()).toBe(firstDisposal);
    expect(host.renderer.inspect().state).toBe('disposed');
    expect((await firstDisposal).ok).toBe(true);
    expect((await host.renderer.dispose()).ok).toBe(true);
  });
});
