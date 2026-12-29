// Dawn Metal GPU regression test (UE 5.10 VolumetricRenderTarget.cpp:1123):
// Forward 4x MSAA (and MSAA+FXAA) with VolumetricCloudLayer + transparent meshes must blend
// clouds directly onto `SceneTextures.Color.Target` (`msaaColor`) so `standard-forward-transparent`
// preserves the full cloud layer instead of overwriting `hdrColor` with stale `msaaColor`.

import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { constantVolume } from '../../../../runtime/src/__tests__/helpers/volume-material';
import { KernelRenderHost } from '../../bridge/kernel-render-host';
import {
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  Camera,
  perspective,
  TONEMAP_NONE,
} from '../../components/camera';
import { DirectionalLight, MeshFilter, MeshRenderer } from '../../components/index';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import { Materials } from '../../index';
import { createOwnedHeadlessKernelWithDevice } from '../../kernel/__tests__/owned-kernel.fixture';
import { cloudSyncPlugin } from '../plugin';

const SIZE = 96;

function upperSkyMeanRgb(rgba: Uint8Array, width: number, height: number): number {
  let sum = 0;
  let count = 0;
  const maxY = Math.floor(height * 0.45);
  for (let y = 0; y < maxY; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      sum += ((rgba[o] ?? 0) + (rgba[o + 1] ?? 0) + (rgba[o + 2] ?? 0)) / (3 * 255);
      count++;
    }
  }
  return sum / Math.max(1, count);
}

describe('Forward 4x MSAA preserves VolumetricCloudLayer across transparent passes (Dawn Metal)', () => {
  it('keeps emissive volumetric clouds intact under MSAA and MSAA+FXAA when transparent meshes are present', {
    timeout: 120_000,
  }, async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const { assets, material } = await constantVolume(0.003, [0.0009, 0.0009, 0.0009]);
    const world = new World({ assets });
    try {
      const boxMesh = assets.create(createBoxGeometry(1.2, 1.2, 1.2).unwrap()).unwrap();
      const glassMat = assets
        .create(
          Materials.surface({
            shadingModel: 'thin-translucent',
            baseColor: [0.9, 0.96, 0.98, 1],
            transmittanceColor: [0.95, 0.96, 0.98],
            surfaceCoverage: 1.0,
            coatingOpacity: 0.015,
            roughness: 0.04,
            ior: 1.5,
            renderState: { cullMode: 'none' },
          }),
        )
        .unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.35, -0.55, -0.75]),
            color: new Float32Array([1.0, 0.94, 0.86]),
            intensity: 5.0,
          },
        })
        .unwrap();
      world
        .spawn({
          component: VolumetricCloudLayer,
          data: {
            material,
            enabled: true,
            bottomMeters: 1400,
            thicknessMeters: 3600,
          },
        })
        .unwrap();
      // Place a transparent mesh in the lower foreground so `standard-forward-transparent` executes
      // while leaving the upper sky unobstructed.
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 10.2, -5.0]) } },
          { component: MeshFilter, data: { assetHandle: boxMesh } },
          { component: MeshRenderer, data: { materials: [glassMat] } },
        )
        .unwrap();

      const eye: [number, number, number] = [0, 10, 0];
      const camEnt = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, [0, 16, -24], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.5, far: 10000 }),
              clearColor: new Float32Array([0.02, 0.02, 0.05, 1]),
              antialias: ANTIALIAS_NONE,
              bloom: 0,
              exposure: 1.0,
              tonemap: TONEMAP_NONE,
            },
          },
        )
        .unwrap();
      propagateTransforms(world).unwrap();

      let ticket = 900;
      const renderMode = async (antialias: number): Promise<Uint8Array> => {
        const cam = world.get(camEnt, Camera).unwrap();
        world.set(camEnt, Camera, { ...cam, antialias }).unwrap();
        let last: Uint8Array = new Uint8Array(0);
        for (let f = 0; f < 4; f++) {
          const id = ++ticket;
          host
            .renderWorld(world, {
              width: SIZE,
              height: SIZE,
              renderPath: 'forward',
              readbackTicketId: id,
            })
            .unwrap();
          last = (await host.readbackTicket(id)).unwrap().pixels;
        }
        return last;
      };

      const noneImg = await renderMode(ANTIALIAS_NONE);
      const msaaImg = await renderMode(ANTIALIAS_MSAA);
      const msaaFxaaImg = await renderMode(ANTIALIAS_MSAA_FXAA);

      const noneSky = upperSkyMeanRgb(noneImg, SIZE, SIZE);
      const msaaSky = upperSkyMeanRgb(msaaImg, SIZE, SIZE);
      const msaaFxaaSky = upperSkyMeanRgb(msaaFxaaImg, SIZE, SIZE);

      // Clear color sky alone is ~0.03; volumetric clouds raise upper-sky luminance well above 0.08
      expect(noneSky).toBeGreaterThan(0.08);
      // Both MSAA and MSAA+FXAA must preserve the cloud layer (within 15% of NONE, never wiped back to ~0.03)
      expect(msaaSky).toBeGreaterThan(noneSky * 0.85);
      expect(msaaFxaaSky).toBeGreaterThan(noneSky * 0.85);
      // UE 5.10 native path: cloud-layer-resolve blends directly into msaaColor with zero extra resync blit pass
      const passNames = host.getExecutedPassNames();
      expect(passNames).toContain('cloud-layer-resolve');
      expect(passNames).toContain('standard-forward-transparent');
      expect(passNames).not.toContain('standard-msaa-color-resync-transparent');
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      assets.dispose();
      kernel.dispose();
    }
  });
});
