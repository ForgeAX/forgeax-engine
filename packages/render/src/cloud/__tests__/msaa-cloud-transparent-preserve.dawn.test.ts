// Dawn Metal GPU regression test (UE 5.9 VolumetricRenderTarget.cpp:1123):
// Forward 4x MSAA (and MSAA+FXAA) with VolumetricCloudLayer + transparent meshes must blend
// clouds directly onto `SceneTextures.Color.Target` (`msaaColor`) so `standard-forward-transparent`
// preserves the full cloud layer instead of overwriting `hdrColor` with stale `msaaColor`.

import { readFileSync } from 'node:fs';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS,
  SIMPLE_VOLUMETRIC_CLOUD_PRESETS,
} from '../../../../engine/src/content/clouds';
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
import { worldRenderResources } from '../../resource-scope';
import { cloudMaterialInstanceKind, cloudMaterialKind } from '../authoring/assets';
import { cloudIdentity } from '../authoring/identity';
import { cloudMediumModule, cloudRendererParameterNames } from '../authoring/renderer-program';
import {
  CLOUD_RENDERER_UNIFORM_ABI_VERSION,
  type CloudMaterialAsset,
  type CloudMaterialInstanceAsset,
  type CloudParameter,
} from '../contracts';

afterEach(() => vi.restoreAllMocks());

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
  it('keeps wispy volumetric clouds intact under MSAA and MSAA+FXAA when transparent meshes are present', {
    timeout: 120_000,
  }, async () => {
    const wgslSource = readFileSync(
      new URL('../../../../engine/content/assets/simple-volumetric-cloud.wgsl', import.meta.url),
      'utf8',
    );
    const parameters = SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS as unknown as Record<
      string,
      CloudParameter
    >;

    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    try {
      assets.installDecoder(cloudMaterialKind, {
        decode: async ({ envelope }) => ok(envelope.payload as CloudMaterialAsset),
        prepare: (value) => ok(value),
      });
      assets.installDecoder(cloudMaterialInstanceKind, {
        decode: async ({ envelope }) => ok(envelope.payload as CloudMaterialInstanceAsset),
        prepare: (value) => ok(value),
      });

      const variants = [false, true].map((detail) => ({
        staticValues: { detail },
        programIdentity: `simple-cloud-detail-${detail}`,
        artifact: `program-${Number(detail)}.wgsl`,
        compilerIdentity: 'fixture',
        programDigest: 'fixture',
        bindings: [],
        renderer: {
          uniformAbiVersion: CLOUD_RENDERER_UNIFORM_ABI_VERSION,
          artifact: `renderer-${Number(detail)}.wgsl`,
          programDigest: 'fixture',
          bindings: [],
          parameterNames: cloudRendererParameterNames(parameters),
        },
      }));

      const material = assets
        .create(cloudMaterialKind, {
          kind: 'cloud-material',
          version: 2,
          model: 'program',
          cookIdentity: 'msaa-cloud-transparent-test',
          parameters,
          variants,
          rendererPrograms: Object.fromEntries(
            variants.map((variant) => [
              variant.programIdentity,
              cloudMediumModule(wgslSource, parameters, variant.staticValues),
            ]),
          ),
        } satisfies CloudMaterialAsset)
        .unwrap();

      const instance = assets
        .create(cloudMaterialInstanceKind, {
          kind: 'cloud-material-instance',
          version: 1,
          material: 'msaa-cloud-guid',
          parameterIdentity: cloudIdentity(parameters),
          overrides: {
            ...(SIMPLE_VOLUMETRIC_CLOUD_PRESETS.wispy as unknown as CloudMaterialInstanceAsset['overrides']),
            extinctionPerMeter: 0.012,
            coverage: 0.85,
          },
        } satisfies CloudMaterialInstanceAsset)
        .unwrap();

      const scope = worldRenderResources(world);
      vi.spyOn(scope, 'sourceForAsset').mockImplementation((handle) =>
        handle === material ? { guid: 'msaa-cloud-guid' } : { guid: `instance-${handle}` },
      );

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
            materialInstance: instance as never,
            enabled: true,
            bottomMeters: 1400,
            thicknessMeters: 3600,
            coverageBias: 0.25,
            msContribution: 0.6,
            msOcclusion: 0.5,
            castCloudShadows: false,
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
      // UE 5.9 native path: cloud-layer-resolve blends directly into msaaColor with zero extra resync blit pass
      const passNames = host.getExecutedPassNames();
      expect(passNames).toContain('cloud-layer-resolve');
      expect(passNames).toContain('standard-forward-transparent');
      expect(passNames).not.toContain('standard-msaa-color-resync-transparent');
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
