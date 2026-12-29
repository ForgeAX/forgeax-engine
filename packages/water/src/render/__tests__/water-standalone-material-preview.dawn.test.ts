// Dawn WebGPU regression test for R2-04:
// Rendering engine built-in water materials (`material/water/lake`, `ocean`, `river`) on a
// standalone preview mesh (MeshFilter + MeshRenderer, zero WaterBody / WaterZone entities)
// must compile without WGSL `#if` or bind-group validation errors and render non-blank water pixels.

import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  Camera,
  DirectionalLight,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
  samplerContribution,
} from '@forgeax/engine-render';
import { KernelRenderHost } from '@forgeax/engine-render/kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernelWithDevice } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import { createWaterMaterialAsset, type WaterMaterialKind } from '../../material-family';
import { WATER_SURFACE_WGSL } from '../../shaders/embedded';
import { createWaterKernelHost, toRuntimeSlwMaterialAsset } from './water-host.fixture';
import { createWaterAssetRegistry } from './water-registry.fixture';

function countDistinctFromCorner(pixels: Uint8Array, threshold = 8): number {
  const bgR = pixels[0] ?? 0;
  const bgG = pixels[1] ?? 0;
  const bgB = pixels[2] ?? 0;
  let changed = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const dr = Math.abs((pixels[i] ?? 0) - bgR);
    const dg = Math.abs((pixels[i + 1] ?? 0) - bgG);
    const db = Math.abs((pixels[i + 2] ?? 0) - bgB);
    if (dr + dg + db > threshold) changed++;
  }
  return changed;
}

describe('Standalone Water Material Preview [dawn]', () => {
  it.each<WaterMaterialKind>([
    'lake',
    'ocean',
    'river',
  ])('compiles and renders material/water/%s on a standalone sphere without WaterBody/WaterZone', async (kind) => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const deviceErrors: string[] = [];
    const offError = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const host = createWaterKernelHost(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = createWaterAssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });

    try {
      const sphere = assets.create(createPrimitiveMesh('sphere').unwrap()).unwrap();
      const authored = createWaterMaterialAsset({ kind });
      const runtimeSlw = toRuntimeSlwMaterialAsset(kind);
      const waterMat = assets
        .create({
          ...runtimeSlw,
          surface: authored.surface,
        })
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(0, 0, 0) } },
          { component: MeshFilter, data: { assetHandle: sphere } },
          { component: MeshRenderer, data: { materials: [waterMat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(0, 0, 3.2) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.05, far: 100 }),
              clearColor: new Float32Array([0.04, 0.05, 0.08, 1]),
            },
          },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: { direction: [-0.5, -1, -0.3], intensity: 2.5, color: [1, 1, 1] },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: [0.65, 0.8, 1.0], intensity: 1.2 },
        })
        .unwrap();

      const size = 64;
      for (let frame = 0; frame < 3; frame++) {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        const res = host.renderWorld(world, {
          width: size,
          height: size,
          deltaSeconds: 1 / 60,
          elapsedSeconds: (frame + 1) / 60,
          readbackTicketId: frame === 2 ? 7400 : undefined,
        });
        expect(res.ok, `renderWorld frame ${frame} failed`).toBe(true);
      }

      const pixels = (await host.readbackTicket(7400)).unwrap().pixels;
      const validationError = await native.popErrorScope();

      expect(validationError, `WebGPU validation error for water/${kind}`).toBeNull();
      expect(deviceErrors, `Kernel device errors for water/${kind}`).toEqual([]);
      // Standalone water material preview must activate SLW model bindings even with zero WaterBody/WaterZone entities.
      expect(host.waterSystems.hasSurfaces).toBe(true);
      expect(host.waterSystems.framePool.getBodyDataBufferId()).toBeDefined();
      expect(host.waterSystems.framePool.getWaveDataBufferId()).toBeDefined();

      // Center sphere pixels must differ from corner clear background and not be all-white.
      const shadedPixels = countDistinctFromCorner(pixels, 12);
      const cx = (32 * size + 32) * 4;
      expect(
        shadedPixels,
        `water/${kind} preview sphere did not render (corner=[${pixels[0]},${pixels[1]},${pixels[2]},${pixels[3]}], center=[${pixels[cx]},${pixels[cx + 1]},${pixels[cx + 2]},${pixels[cx + 3]}])`,
      ).toBeGreaterThan(200);

      let nonWhite = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if ((pixels[i] ?? 0) < 250 || (pixels[i + 1] ?? 0) < 250 || (pixels[i + 2] ?? 0) < 250) {
          nonWhite++;
        }
      }
      expect(nonWhite / (size * size)).toBeGreaterThan(0.5);
    } finally {
      offError();
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it.each<WaterMaterialKind>([
    'lake',
    'ocean',
    'custom',
    'far-mesh',
  ])('renders Pack-cooked material/water/%s with a sourceTemplate projection in both Water-enabled and thumbnail (no-water) hosts', async (kind) => {
    for (const withWaterHost of [true, false]) {
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
      const deviceErrors: string[] = [];
      const offError = kernel.onDeviceError((msg) => deviceErrors.push(msg));
      const host = withWaterHost
        ? createWaterKernelHost(kernel, {
            renderPlugins: [standard3dBrowserPlugin()],
            headless: true,
            outputFormat: 'rgba8unorm',
          }).unwrap()
        : KernelRenderHost.create(kernel, {
            renderPlugins: [standard3dBrowserPlugin()],
            headless: true,
            outputFormat: 'rgba8unorm',
            autoSyncAssets: true,
            autoSyncEcsFeatures: true,
          }).unwrap();
      const assets = createWaterAssetRegistry();
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });

      try {
        const sphere = assets.create(createPrimitiveMesh('sphere').unwrap()).unwrap();
        const authored = createWaterMaterialAsset({ kind });
        const runtimeSlw = toRuntimeSlwMaterialAsset(kind);
        const waterMat = assets
          .create({
            ...runtimeSlw,
            surface: authored.surface,
          })
          .unwrap();

        // Simulate Pack-cooked MaterialRenderProjection whose sourceTemplate fails with
        // `shader-module-not-found` if slot validation invokes selectAddress on SLW passes,
        // and supplies `forgeax_material::water_surface` in templateSources (matching Pack).
        const registryInternal = assets as unknown as {
          getMaterialProjection?: (handle: unknown) => { ok: boolean; value?: unknown };
        };
        const origProjection = registryInternal.getMaterialProjection?.bind(assets);
        registryInternal.getMaterialProjection = (handle: unknown) => {
          if (handle === waterMat) {
            return {
              ok: true,
              value: {
                materialGuid: `019fc0e7-1000-7000-8000-00000000010${withWaterHost ? '1' : '2'}`,
                specializationKey: `water-${kind}-cooked`,
                passes: [],
                programs: {},
                sourceTemplate: {
                  sources: {
                    engine: {
                      'forgeax::single-layer-water':
                        '#define_import_path forgeax::single-layer-water',
                    },
                    project: {
                      'forgeax_material::water_surface': WATER_SURFACE_WGSL,
                    },
                  },
                  select: () => {
                    throw Object.assign(
                      new Error(
                        'shader-module-not-found: every referenced module exists in the source catalog',
                      ),
                      { code: 'shader-module-not-found' },
                    );
                  },
                },
              },
            };
          }
          return origProjection ? origProjection(handle) : { ok: false };
        };

        world
          .spawn(
            { component: Transform, data: { pos: Float32Array.of(0, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: sphere } },
            { component: MeshRenderer, data: { materials: [waterMat] } },
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: Float32Array.of(0, 0, 3.2) } },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.05, far: 100 }),
                clearColor: new Float32Array([0.04, 0.05, 0.08, 1]),
              },
            },
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: { direction: [-0.5, -1, -0.3], intensity: 2.5, color: [1, 1, 1] },
          })
          .unwrap();
        world
          .spawn({
            component: Skylight,
            data: { color: [0.65, 0.8, 1.0], intensity: 1.2 },
          })
          .unwrap();

        const size = 64;
        const ticket = withWaterHost ? 7500 : 7600;
        for (let frame = 0; frame < 3; frame++) {
          world.update(1 / 60).unwrap();
          propagateTransforms(world).unwrap();
          const res = host.renderWorld(world, {
            width: size,
            height: size,
            deltaSeconds: 1 / 60,
            elapsedSeconds: (frame + 1) / 60,
            readbackTicketId: frame === 2 ? ticket : undefined,
          });
          expect(
            res.ok,
            `renderWorld(water/${kind}, withWaterHost=${withWaterHost}) failed: ${res.ok ? '' : JSON.stringify(res.error)}`,
          ).toBe(true);
        }

        const pixels = (await host.readbackTicket(ticket)).unwrap().pixels;
        const validationError = await native.popErrorScope();
        expect(
          validationError,
          `WebGPU validation error for water/${kind} (withWaterHost=${withWaterHost})`,
        ).toBeNull();
        expect(
          deviceErrors,
          `Kernel device errors for water/${kind} (withWaterHost=${withWaterHost})`,
        ).toEqual([]);

        const shadedPixels = countDistinctFromCorner(pixels, 12);
        expect(
          shadedPixels,
          `water/${kind} preview sphere did not render (withWaterHost=${withWaterHost})`,
        ).toBeGreaterThan(200);
        let nonWhite = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if ((pixels[i] ?? 0) < 250 || (pixels[i + 1] ?? 0) < 250 || (pixels[i + 2] ?? 0) < 250) {
            nonWhite++;
          }
        }
        expect(nonWhite / (size * size)).toBeGreaterThan(0.5);
      } finally {
        offError();
        host.dispose();
        kernel.dispose();
      }
    }
  }, 90_000);
});
