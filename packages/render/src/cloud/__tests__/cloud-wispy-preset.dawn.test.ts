// Dawn Metal GPU regression test for built-in `EngineContent.clouds.wispy` preset and
// `simple-volumetric-cloud.wgsl` cirrus extinction calibration:
//   - Verifies wispy clouds render genuine translucent streaks (`0.35 < meanTransmittance < 0.96`)
//   - Verifies non-zero finite HDR cloud radiance and zero NaN/Inf pixels
//   - Verifies `extinctionPerMeter: 0` cleanly yields transmittance == 1.0

import { readFileSync } from 'node:fs';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS,
  SIMPLE_VOLUMETRIC_CLOUD_PRESETS,
} from '../../../../engine/src/content/clouds';
import { createOwnedHeadlessKernel } from '../../__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../../bridge/kernel-render-host';
import { Camera, perspective, TONEMAP_NONE } from '../../components/camera';
import { DirectionalLight } from '../../components/index';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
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

function halfToFloat32(h: number): number {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) {
    return (s ? -1 : 1) * 2 ** -14 * (f / 1024);
  }
  if (e === 31) {
    return f ? Number.NaN : s ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  }
  return (s ? -1 : 1) * 2 ** (e - 15) * (1 + f / 1024);
}

function summarizeHdr(bytes: Uint8Array): {
  readonly meanR: number;
  readonly meanLuma: number;
  readonly maxLuma: number;
  readonly nonFinite: number;
} {
  const u16 = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  const pixelCount = u16.length >> 2;
  let sumR = 0;
  let sumLuma = 0;
  let maxLuma = 0;
  let valid = 0;
  let nonFinite = 0;
  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4;
    const r = halfToFloat32(u16[o] ?? 0);
    const g = halfToFloat32(u16[o + 1] ?? 0);
    const b = halfToFloat32(u16[o + 2] ?? 0);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
      nonFinite += 1;
      continue;
    }
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sumR += r;
    sumLuma += luma;
    if (luma > maxLuma) maxLuma = luma;
    valid += 1;
  }
  const inv = 1 / Math.max(valid, 1);
  return {
    meanR: sumR * inv,
    meanLuma: sumLuma * inv,
    maxLuma,
    nonFinite,
  };
}

describe('EngineContent.clouds.wispy preset calibration (Dawn Metal)', () => {
  it('renders translucent wispy clouds with calibrated transmittance, non-zero radiance, and zero NaN/Inf', {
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
    const kernel = await createOwnedHeadlessKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    try {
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
      const eye: [number, number, number] = [0, 10, 0];
      world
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
              clearColor: new Float32Array([0, 0, 0, 1]),
              antialias: 0,
              bloom: 0,
              exposure: 1.0,
              tonemap: TONEMAP_NONE,
            },
          },
        )
        .unwrap();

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
          cookIdentity: 'simple-volumetric-cloud-wispy-test',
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

      const makeInstance = (overrides: CloudMaterialInstanceAsset['overrides']) =>
        assets
          .create(cloudMaterialInstanceKind, {
            kind: 'cloud-material-instance',
            version: 1,
            material: 'simple-cloud-guid',
            parameterIdentity: cloudIdentity(parameters),
            overrides,
          } satisfies CloudMaterialInstanceAsset)
          .unwrap();

      const wispyInstance = makeInstance(
        SIMPLE_VOLUMETRIC_CLOUD_PRESETS.wispy as unknown as CloudMaterialInstanceAsset['overrides'],
      );
      const zeroExtInstance = makeInstance({
        ...(SIMPLE_VOLUMETRIC_CLOUD_PRESETS.wispy as unknown as CloudMaterialInstanceAsset['overrides']),
        extinctionPerMeter: 0,
      });

      const scope = worldRenderResources(world);
      vi.spyOn(scope, 'sourceForAsset').mockImplementation((handle) =>
        handle === material ? { guid: 'simple-cloud-guid' } : { guid: `instance-${handle}` },
      );

      const layer = world
        .spawn({
          component: VolumetricCloudLayer,
          data: {
            material,
            materialInstance: wispyInstance as never,
            bottomMeters: 1400,
            thicknessMeters: 3600,
            diagnosticMode: 0,
          },
        })
        .unwrap();

      let ticket = 7100;
      const renderHdr = async (frames: number) => {
        for (let i = 1; i < frames; i++) {
          host.renderWorld(world, { width: SIZE, height: SIZE }).unwrap();
        }
        ticket += 1;
        host
          .renderWorld(world, { width: SIZE, height: SIZE, hdrReadbackTicketId: ticket })
          .unwrap();
        return summarizeHdr((await host.readbackTicket(ticket)).unwrap().pixels);
      };

      // 1. Lit wispy clouds over black sky: genuine non-zero finite HDR radiance.
      const lit = await renderHdr(6);
      const status = host.getSubsystemsStatus().volumetricCloud;
      expect(status.issue).toBeUndefined();
      expect(status.active).toBe(true);
      expect(status.feature?.medium).toBe('program');
      expect(lit.nonFinite).toBe(0);
      expect(lit.meanLuma, JSON.stringify(lit)).toBeGreaterThan(0.01);
      expect(lit.maxLuma, JSON.stringify(lit)).toBeGreaterThan(0.05);

      // 2. Transmittance diagnostic mode 3: translucent wispy sky (0.35 < meanTransmittance < 0.96).
      world.set(layer, VolumetricCloudLayer, { diagnosticMode: 3 } as never).unwrap();
      const trans = await renderHdr(6);
      expect(trans.nonFinite).toBe(0);
      const meanTransmittance = trans.meanR;
      expect(meanTransmittance, JSON.stringify(trans)).toBeLessThan(0.96);
      expect(meanTransmittance, JSON.stringify(trans)).toBeGreaterThan(0.35);

      // 3. Zero extinction cleanly gates both cumulus and cirrus to full transmittance (1.0).
      world
        .set(layer, VolumetricCloudLayer, {
          materialInstance: zeroExtInstance as never,
          diagnosticMode: 3,
          initializationRevision: 2,
        } as never)
        .unwrap();
      const emptyTrans = await renderHdr(4);
      expect(emptyTrans.nonFinite).toBe(0);
      expect(emptyTrans.meanR, JSON.stringify(emptyTrans)).toBeGreaterThan(0.99);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
