import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  type KernelStandardCameraInput,
  type RenderQualityGroups,
  type RenderQualityLevel,
  renderProfileForQuality,
  renderProfileForRequirements,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import {
  ANTIALIAS_INHERIT,
  ANTIALIAS_NONE,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

function groupsForTier(tier: RenderQualityLevel): RenderQualityGroups {
  return {
    resolution: tier,
    shadows: tier,
    ambientOcclusion: tier,
    reflections: tier,
    globalIllumination: tier === 'low' ? 'off' : tier,
    volumetrics: tier,
    textures: tier,
    shading: tier,
  };
}

it('activates tier-driven default AA (high->TemporalUpscaler, medium Forward->MSAA+FXAA, low->NONE) when Camera omits antialias', async () => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const width = 64;
  const height = 64;
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    autoSyncAssets: true,
    autoSyncEcsFeatures: true,
  }).unwrap();
  try {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const meshHandle = assets.create(createBoxGeometry(1.4, 1.4, 1.4).unwrap()).unwrap();
    const matHandle = assets
      .create(
        Materials.standard({ baseColor: [1, 1, 1, 1], emissive: [0.5, 0.5, 0.5], roughness: 0.7 }),
      )
      .unwrap();

    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: [0, 0, 0],
            quat: [0, 0, Math.sin(0.3), Math.cos(0.3)],
          },
        },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: { direction: [0, 0, -1], color: [1, 1, 1], intensity: 2 },
      })
      .unwrap();

    // Camera omits `antialias` -> inherits ANTIALIAS_INHERIT (-1)
    const cameraEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 3.2] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
            clearColor: new Float32Array([0, 0, 0, 1]),
            tonemap: 0,
          },
        },
      )
      .unwrap();

    expect(world.get(cameraEntity, Camera).unwrap().antialias).toBe(ANTIALIAS_INHERIT);
    propagateTransforms(world).unwrap();

    let ticket = 800;
    async function renderWithProfile(
      tier: RenderQualityLevel,
      renderPath: 'forward' | 'deferred' = 'forward',
    ) {
      const profile = renderProfileForQuality(
        renderProfileForRequirements({ renderPath }),
        groupsForTier(tier),
      );
      host.setQualityBudgets(profile.quality);
      host.setDefaultAntialias(profile.defaultAntialias);
      let extracted: KernelStandardCameraInput | undefined;
      const id = ++ticket;
      host
        .renderWorld(world, {
          width,
          height,
          renderPath,
          readbackTicketId: id,
          onCameraExtracted: (cam) => {
            extracted = cam;
          },
        })
        .unwrap();
      await host.readbackTicket(id);
      const passes = host.getExecutedPassNames();
      const features = host.renderer.listFeatures();
      const graph = host.inspectGraph();
      return { extracted, passes, features, graph };
    }

    // 1. High tier -> automatically activates kernel.temporalUpscaler
    const high = await renderWithProfile('high', 'forward');
    expect(high.extracted?.sampleCount).toBeUndefined();
    expect(high.extracted?.fxaa).toBe(false);
    expect(high.features.find((f) => f.name === 'kernel.temporalUpscaler')?.enabled).toBe(true);
    expect(high.passes.some((p) => p.includes('temporal-upscaler'))).toBe(true);

    // 2. Medium Forward -> automatically activates 4x MSAA + FXAA (sampleCount === 4 && fxaa === true)
    const medium = await renderWithProfile('medium', 'forward');
    expect(medium.extracted?.sampleCount).toBe(4);
    expect(medium.extracted?.fxaa).toBe(true);
    expect(medium.features.find((f) => f.name === 'kernel.temporalUpscaler')?.enabled).toBe(false);
    expect(medium.passes.some((p) => p.includes('temporal-upscaler'))).toBe(false);
    expect(medium.passes).toContain('standard-grade');
    expect(medium.passes).toContain('standard-final');
    expect(medium.graph?.resources?.some((r) => r.sampleCount === 4)).toBe(true);

    // 3. Low tier -> automatically activates ANTIALIAS_NONE
    const low = await renderWithProfile('low', 'forward');
    expect(low.extracted?.sampleCount).toBeUndefined();
    expect(low.extracted?.fxaa).toBe(false);
    expect(low.features.find((f) => f.name === 'kernel.temporalUpscaler')?.enabled).toBe(false);
    expect(low.passes).not.toContain('standard-final');
    expect(
      low.passes.some(
        (p) => p.includes('temporal-upscaler') || p.includes('taa') || p.includes('fxaa'),
      ),
    ).toBe(false);
    expect(low.graph?.resources?.some((r) => r.sampleCount === 4)).toBe(false);

    // 4. Explicit Camera.antialias = ANTIALIAS_NONE overrides high tier default
    world.set(cameraEntity, Camera, { antialias: ANTIALIAS_NONE }).unwrap();
    const override = await renderWithProfile('high', 'forward');
    expect(override.extracted?.sampleCount).toBeUndefined();
    expect(override.extracted?.fxaa).toBe(false);
    expect(override.features.find((f) => f.name === 'kernel.temporalUpscaler')?.enabled).toBe(
      false,
    );
    expect(override.passes.some((p) => p.includes('temporal-upscaler'))).toBe(false);

    expect(await native.popErrorScope()).toBeNull();
  } finally {
    host.dispose();
    kernel.dispose();
  }
});
