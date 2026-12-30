// Real-GPU Dawn verification for MaterialAsset.parent inheritance:
// verifies master material, value-overridden child instance, and static-switch-overridden
// child instance render with their expected distinct colors and zero WebGPU validation errors.

import { AssetRegistry, createCatalogSource } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createMeshBuilder } from '@forgeax/engine-geometry';
import { createRuntimePackPublication } from '@forgeax/engine-pack/build';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { materialContribution } from '../../assets/asset-decoders';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight, Materials, MeshFilter, MeshRenderer, Skylight } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

function avgRgb(pixels: Uint8Array, width: number, x0: number, y0: number, x1: number, y1: number) {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      r += pixels[i] ?? 0;
      g += pixels[i + 1] ?? 0;
      b += pixels[i + 2] ?? 0;
      n += 1;
    }
  }
  return [r / Math.max(1, n), g / Math.max(1, n), b / Math.max(1, n)] as const;
}

describe('MaterialAsset.parent inheritance real-GPU [dawn]', () => {
  it('renders master, value-overridden child, and static-switch-overridden child distinctly on Dawn WebGPU', async () => {
    const uncapturedErrors: unknown[] = [];
    const { kernel } = await createOwnedHeadlessKernelWithDevice({
      deviceCreated(device) {
        device.addEventListener('uncapturederror', (e) => uncapturedErrors.push(e.error));
      },
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: 144,
      height: 96,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      for (const c of [Transform, Camera, DirectionalLight, Skylight, MeshFilter, MeshRenderer]) {
        world.components.register(c);
      }

      const masterGuid = '01900000-0000-7000-8000-000000000811';
      const childValuesGuid = '01900000-0000-7000-8000-000000000812';
      const packAssets = [
        {
          guid: masterGuid,
          kind: 'material' as const,
          payload: Materials.surface({
            shadingModel: 'clear-coat',
            baseColor: [0.9, 0.08, 0.08, 1],
            roughness: 0.55,
            clearcoat: 0.9,
            clearcoatRoughness: 0.08,
          }),
          refs: [],
          artifacts: {},
        },
        {
          guid: childValuesGuid,
          kind: 'material' as const,
          payload: Materials.instance({
            parent: masterGuid,
            values: { baseColor: [0.08, 0.9, 0.08, 1] },
          }),
          refs: [masterGuid],
          artifacts: {},
        },
      ];
      const runtime = createRuntimePackPublication({
        pack: { assets: packAssets },
        scopeId: 'asset-runtime',
        sourcePath: 'material-parent.pack.ts',
        sourceRevision: 'sha256:0000000000000000000000000000000000000000000000000000000000000001',
        packageUrl: '/material-parent.pack.json',
        inputFingerprint: 'sha256:0000000000000000000000000000000000000000000000000000000000000002',
        digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000003',
        generation: 1,
        outputs: packAssets.map((a) => ({
          guid: a.guid,
          kind: a.kind,
          refs: a.refs,
          artifacts: a.artifacts,
        })),
        externalEvidence: [],
      });
      assets.setCatalogSource(
        createCatalogSource({
          entries: packAssets.map((a) => ({
            guid: a.guid,
            kind: a.kind,
            packageUrl: '/material-parent.pack.json',
            sourcePath: 'material-parent.pack.ts',
            publication: runtime.publication,
          })),
          fetch: async () => new Response(JSON.stringify(runtime.pack)),
        }),
      );
      assets.installDecoder(materialContribution.kind, materialContribution.decoder);

      const masterHandle = (await assets.load(masterGuid, 'material')).unwrap();
      const childValuesHandle = (await assets.load(childValuesGuid, 'material')).unwrap();
      // Runtime child overriding both staticSwitches (clearcoat: false) and baseColor (blue).
      const runtimeSwitchedBlueHandle = assets
        .create(
          Materials.instance({
            parent: masterGuid,
            staticSwitches: { clearcoat: false },
            values: { baseColor: [0.08, 0.12, 0.92, 1] },
          }),
        )
        .unwrap();
      // Runtime child with identical green baseColor as childValuesHandle, but clearcoat disabled.
      const runtimeNoCoatGreenHandle = assets
        .create(
          Materials.instance({
            parent: masterGuid,
            staticSwitches: { clearcoat: false },
            values: { baseColor: [0.08, 0.9, 0.08, 1] },
          }),
        )
        .unwrap();

      const mesh = createMeshBuilder({
        attributes: {
          position: Float32Array.of(-0.55, -0.55, 0, 0.55, -0.55, 0, 0.55, 0.55, 0, -0.55, 0.55, 0),
          normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1),
          uv: Float32Array.of(0, 0, 1, 0, 1, 1, 0, 1),
          tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
        },
        indices: Uint16Array.of(0, 1, 2, 0, 2, 3),
      })
        .build()
        .unwrap();
      const meshHandle = assets.create(mesh).unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0, 0, -1]),
            color: new Float32Array([1, 1, 1]),
            intensity: 3.0,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.2, 0.2, 0.2]), intensity: 0.25 },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 4.5]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 144 / 96, near: 0.1, far: 100 }),
              tonemap: 0,
              antialias: 0,
              bloom: 0,
            },
          },
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([-1.8, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [masterHandle] } },
        )
        .unwrap();
      const centerEntity = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [childValuesHandle] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([1.8, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [runtimeSwitchedBlueHandle] } },
        )
        .unwrap();

      propagateTransforms(world);
      host.renderWorld(world, { width: 144, height: 96, readbackTicketId: 8301 }).unwrap();
      const frame1 = (await host.readbackTicket(8301)).unwrap();

      // Frame 2: swap center quad to same green baseColor with staticSwitches: { clearcoat: false }.
      world.set(centerEntity, MeshRenderer, { materials: [runtimeNoCoatGreenHandle] }).unwrap();
      host.renderWorld(world, { width: 144, height: 96, readbackTicketId: 8302 }).unwrap();
      const frame2 = (await host.readbackTicket(8302)).unwrap();

      // At z=0, camera z=4.5, fov=60deg, aspect=1.5: half-width = 3.897, so x = +/-1.8 projects to px 39 and 105.
      const leftRed = avgRgb(frame1.pixels, 144, 34, 42, 44, 54);
      const centerGreenCoat = avgRgb(frame1.pixels, 144, 67, 42, 77, 54);
      const centerGreenNoCoat = avgRgb(frame2.pixels, 144, 67, 42, 77, 54);
      const rightBlue = avgRgb(frame1.pixels, 144, 100, 42, 110, 54);

      expect(uncapturedErrors).toEqual([]);
      const diag = JSON.stringify({ leftRed, centerGreenCoat, centerGreenNoCoat, rightBlue });
      expect(leftRed[0], diag).toBeGreaterThan(150);
      expect(leftRed[0], diag).toBeGreaterThan(leftRed[1] * 2);
      expect(centerGreenCoat[1], diag).toBeGreaterThan(200);
      expect(centerGreenNoCoat[1], diag).toBeGreaterThan(200);
      // Disabling clearcoat via child staticSwitches removes the white on-axis coat specular highlight.
      expect(centerGreenCoat[0] - centerGreenNoCoat[0], diag).toBeGreaterThan(60);
      expect(centerGreenNoCoat[1], diag).toBeGreaterThan(centerGreenNoCoat[0] * 1.6);
      expect(rightBlue[2], diag).toBeGreaterThan(150);
      expect(rightBlue[2], diag).toBeGreaterThan(rightBlue[0] * 2);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
