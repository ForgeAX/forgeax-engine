// Real Dawn GPU end-to-end regression suite for R32 PBR, Studio IBL, and material-layer fixes:
//   A1: `GpuTextures.bakeStudioEnvironment` + `Skylight.generatedEquirect` + `SkyboxBackground.generatedEquirect` + `ReflectionProbe`
//   A2: `transmission` 1x exposure parity (no exposure^2), double-sided glass (no TIR rim cutout), nested queue-3000 liquid
//   A3: `shadingModel: 'subsurface'` energy conservation in Forward and Deferred white furnace
//   A4: `iridescence` Belcour-Barla Airy thin-film interference on high-metallic IBL-only sphere
//   A5: Deferred `clearcoat` IBL + Deferred `subsurface + clearcoat` routing without losing clearcoat
//   A6: Signed `anisotropyStrength` (+ vs - 90° highlight rotation)

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry, createSphereGeometry } from '@forgeax/engine-geometry';
import { Materials } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import {
  Camera,
  DirectionalLight,
  MeshFilter,
  MeshRenderer,
  orthographic,
  perspective,
  ReflectionProbe,
  SkyboxBackground,
  Skylight,
  TONEMAP_LINEAR,
} from '../../components/index';
import { GpuTextures } from '../../gpu-textures';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

async function createDawnKernel() {
  const uncapturedErrors: unknown[] = [];
  const { kernel } = await createOwnedHeadlessKernelWithDevice({
    deviceCreated(device) {
      device.addEventListener('uncapturederror', (e) => uncapturedErrors.push(e.error));
    },
  });
  return { kernel, uncapturedErrors };
}

function registerAll(world: World): void {
  world.components.register(Transform).unwrap();
  world.components.register(Camera).unwrap();
  world.components.register(DirectionalLight).unwrap();
  world.components.register(Skylight).unwrap();
  world.components.register(SkyboxBackground).unwrap();
  world.components.register(ReflectionProbe).unwrap();
  world.components.register(MeshFilter).unwrap();
  world.components.register(MeshRenderer).unwrap();
}

function diskStats(pixels: Uint8Array, width: number, cx: number, cy: number, radius: number) {
  let r = 0;
  let g = 0;
  let b = 0;
  let maxLum = 0;
  let minLum = 255;
  let n = 0;
  const r2 = radius * radius;
  const lums: number[] = [];
  for (
    let y = Math.max(0, Math.floor(cy - radius));
    y <= Math.min(width - 1, Math.ceil(cy + radius));
    y++
  ) {
    for (
      let x = Math.max(0, Math.floor(cx - radius));
      x <= Math.min(width - 1, Math.ceil(cx + radius));
      x++
    ) {
      if ((x - cx) ** 2 + (y - cy) ** 2 > r2) continue;
      const i = (y * width + x) * 4;
      const pr = pixels[i] ?? 0;
      const pg = pixels[i + 1] ?? 0;
      const pb = pixels[i + 2] ?? 0;
      const lum = 0.2126 * pr + 0.7152 * pg + 0.0722 * pb;
      r += pr;
      g += pg;
      b += pb;
      if (lum > maxLum) maxLum = lum;
      if (lum < minLum) minLum = lum;
      lums.push(lum);
      n++;
    }
  }
  const meanR = r / Math.max(1, n);
  const meanG = g / Math.max(1, n);
  const meanB = b / Math.max(1, n);
  const meanLum = 0.2126 * meanR + 0.7152 * meanG + 0.0722 * meanB;
  let varSum = 0;
  for (const l of lums) varSum += (l - meanLum) * (l - meanLum);
  return {
    meanR,
    meanG,
    meanB,
    meanLum,
    maxLum,
    minLum,
    stdLum: Math.sqrt(varSum / Math.max(1, n)),
  };
}

function pixelAt(
  pixels: Uint8Array,
  width: number,
  x: number,
  y: number,
): [number, number, number] {
  const i = (y * width + x) * 4;
  return [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0];
}

describe('R32 Studio IBL, Transmission, Subsurface, Iridescence, Clearcoat & Anisotropy [dawn]', () => {
  it('A1: renders GpuTextures.bakeStudioEnvironment via Skylight.generatedEquirect on Frame 1 and inside ReflectionProbe', async () => {
    const { kernel, uncapturedErrors } = await createDawnKernel();
    const size = 96;
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: size,
      height: size,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      registerAll(world);

      const studioEnv = GpuTextures.bakeStudioEnvironment(assets, {
        preset: 'jewelry',
        width: 256,
      }).unwrap();
      const sphere = assets.create(createSphereGeometry(0.72, 36, 24).unwrap()).unwrap();
      const chromeMat = assets
        .create(
          Materials.standard({
            baseColor: [0.95, 0.95, 0.95, 1],
            metallic: 1.0,
            roughness: 0.06,
          }),
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 2.2] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
              clearColor: [0.02, 0.02, 0.02, 1],
              tonemap: TONEMAP_LINEAR,
              exposure: 0.55,
            },
          },
        )
        .unwrap();
      const skyEntity = world
        .spawn({
          component: Skylight,
          data: { generatedEquirect: studioEnv.equirect, intensity: 1.0 },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: sphere } },
          { component: MeshRenderer, data: { materials: [chromeMat] } },
        )
        .unwrap();
      propagateTransforms(world);

      // Frame 1 MUST already contain directional HDR softbox reflections (no flat white, no black frame).
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 8101 }).unwrap();
      const f1 = (await host.readbackTicket(8101)).unwrap();
      const f1Stats = diskStats(f1.pixels, size, size / 2, size / 2, size * 0.28);
      expect(f1Stats.maxLum).toBeGreaterThan(180);
      expect(f1Stats.stdLum).toBeGreaterThan(22);

      // Add a ReflectionProbe without SkyboxBackground: unoccluded probe sky must still capture
      // the Skylight HDR softboxes rather than black clearColor.
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0.4, 0.5] } },
          {
            component: ReflectionProbe,
            data: { resolution: 64, halfExtents: [4, 4, 4], boxProjection: true },
          },
        )
        .unwrap();
      propagateTransforms(world);
      for (let i = 0; i < 6; i++) {
        host.renderWorld(world, { width: size, height: size, readbackTicketId: 8110 + i }).unwrap();
        await host.readbackTicket(8110 + i);
      }
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 8120 }).unwrap();
      const probeShot = (await host.readbackTicket(8120)).unwrap();
      const probeStats = diskStats(probeShot.pixels, size, size / 2, size / 2, size * 0.28);
      expect(probeStats.maxLum).toBeGreaterThan(150);
      expect(probeStats.meanLum).toBeGreaterThan(45);

      // Verify SkyboxBackground.generatedEquirect lights up background corners too.
      world
        .spawn({ component: SkyboxBackground, data: { generatedEquirect: studioEnv.equirect } })
        .unwrap();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 8121 }).unwrap();
      const bgShot = (await host.readbackTicket(8121)).unwrap();
      const corner = pixelAt(bgShot.pixels, size, 4, 4);
      expect(corner[0] + corner[1] + corner[2]).toBeGreaterThan(60);

      // Keep skyEntity live for the assertion above; verify zero GPU validation errors.
      expect(skyEntity).toBeDefined();
      expect(uncapturedErrors).toEqual([]);
      studioEnv.dispose();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('A2: keeps transmission at 1x exposure (not exposure^2) and refracts nested queue-3000 transparent interiors', async () => {
    const { kernel, uncapturedErrors } = await createDawnKernel();
    const size = 96;
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: size,
      height: size,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      registerAll(world);

      const quad = assets.create(createPlaneGeometry(4, 4, 1, 1).unwrap()).unwrap();
      const sphere = assets.create(createSphereGeometry(0.55, 28, 18).unwrap()).unwrap();
      const bgMat = assets.create(Materials.unlit([0.45, 0.45, 0.45, 1])).unwrap();
      const glassMat = assets
        .create(
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            roughness: 0.02,
            metallic: 0.0,
            transmission: 0.96,
            ior: 1.02,
            thickness: 0.1,
            renderState: { cullMode: 'none' },
          }),
        )
        .unwrap();
      const innerLiquidMat = assets
        .create(
          Materials.unlit([0.95, 0.08, 0.06, 0.85], {
            blendMode: 'alpha',
          }),
        )
        .unwrap();

      const cam = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 3.0] } },
          {
            component: Camera,
            data: {
              ...orthographic({
                left: -1.5,
                right: 1.5,
                top: 1.5,
                bottom: -1.5,
                near: 0.1,
                far: 20,
              }),
              clearColor: [0, 0, 0, 1],
              tonemap: TONEMAP_LINEAR,
              exposure: 0.5,
            },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, -1.5] } },
          { component: MeshFilter, data: { assetHandle: quad } },
          { component: MeshRenderer, data: { materials: [bgMat] } },
        )
        .unwrap();
      const glassEntity = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0.5] } },
          { component: MeshFilter, data: { assetHandle: sphere } },
          { component: MeshRenderer, data: { materials: [glassMat] } },
        )
        .unwrap();
      propagateTransforms(world);

      const renderExposure = async (exposure: number, ticket: number) => {
        world
          .set(cam, Camera, {
            ...orthographic({ left: -1.5, right: 1.5, top: 1.5, bottom: -1.5, near: 0.1, far: 20 }),
            clearColor: [0, 0, 0, 1],
            tonemap: TONEMAP_LINEAR,
            exposure,
          })
          .unwrap();
        host.renderWorld(world, { width: size, height: size, readbackTicketId: ticket }).unwrap();
        const rb = (await host.readbackTicket(ticket)).unwrap();
        const center = pixelAt(rb.pixels, size, size >> 1, size >> 1);
        const outer = pixelAt(rb.pixels, size, 8, 8);
        return { center, outer };
      };

      const lowExp = await renderExposure(0.5, 8201);
      const midExp = await renderExposure(1.0, 8202);
      // Center refracted brightness MUST track outer background brightness (~0.92x Fresnel loss),
      // NOT drop by an extra factor of exposure (0.5x) at exposure=0.5!
      const ratioLow = lowExp.center[0] / Math.max(lowExp.outer[0], 1);
      const ratioMid = midExp.center[0] / Math.max(midExp.outer[0], 1);
      expect(ratioLow).toBeGreaterThan(0.75);
      expect(Math.abs(ratioLow - ratioMid)).toBeLessThan(0.14);

      // Spawn a queue-3000 transparent red liquid quad behind the outer glass sphere:
      // must render in standard-transparent-pre and be visibly refracted through glass!
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, -0.3] } },
          { component: MeshFilter, data: { assetHandle: quad } },
          { component: MeshRenderer, data: { materials: [innerLiquidMat] } },
        )
        .unwrap();
      propagateTransforms(world);
      const nested = await renderExposure(1.0, 8203);
      expect(nested.center[0]).toBeGreaterThan(nested.center[2] * 2.0);
      expect(glassEntity).toBeDefined();
      expect(uncapturedErrors).toEqual([]);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('A3/A4/A5/A6: verifies subsurface energy conservation, metallic iridescence IBL, deferred subsurface+clearcoat, and signed anisotropy', async () => {
    const { kernel, uncapturedErrors } = await createDawnKernel();
    const size = 96;
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: size,
      height: size,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      registerAll(world);

      const sphere = assets.create(createSphereGeometry(0.7, 36, 24).unwrap()).unwrap();
      const studioEnv = GpuTextures.bakeStudioEnvironment(assets, {
        preset: 'studio',
        width: 256,
      }).unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 2.2] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
              clearColor: [0, 0, 0, 1],
              tonemap: TONEMAP_LINEAR,
              exposure: 0.7,
            },
          },
        )
        .unwrap();
      const sky = world
        .spawn({ component: Skylight, data: { color: [0.6, 0.6, 0.6], intensity: 1.0 } })
        .unwrap();
      const obj = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: sphere } },
          {
            component: MeshRenderer,
            data: {
              materials: [
                assets
                  .create(
                    Materials.surface({
                      shadingModel: 'subsurface',
                      baseColor: [0.85, 0.85, 0.85, 1],
                      roughness: 0.85,
                      subsurfaceColor: [0.9, 0.9, 0.9],
                      subsurfaceOpacity: 0.2,
                    }),
                  )
                  .unwrap(),
              ],
            },
          },
        )
        .unwrap();
      propagateTransforms(world);

      // A3: Subsurface white-furnace check (albedo 0.85 + sss 0.9 under uniform 0.6 sky at exposure 0.7):
      // Energy-conserving total linear radiance must stay <= 0.6 * 0.7 = 0.42 (sRGB <= ~180), never clipped to 255!
      host
        .renderWorld(world, {
          width: size,
          height: size,
          renderPath: 'forward',
          readbackTicketId: 8301,
        })
        .unwrap();
      const sssFwd = (await host.readbackTicket(8301)).unwrap();
      const sssFwdCenter = pixelAt(sssFwd.pixels, size, size >> 1, size >> 1);
      expect(sssFwdCenter[0]).toBeLessThan(205);

      host
        .renderWorld(world, {
          width: size,
          height: size,
          renderPath: 'deferred',
          readbackTicketId: 8302,
        })
        .unwrap();
      const sssDef = (await host.readbackTicket(8302)).unwrap();
      const sssDefCenter = pixelAt(sssDef.pixels, size, size >> 1, size >> 1);
      expect(sssDefCenter[0]).toBeLessThan(205);

      // A4: Metallic iridescence under IBL-only studio lighting (zero direct lights) must produce strong RGB shift.
      world.set(sky, Skylight, { generatedEquirect: studioEnv.equirect, intensity: 1.0 }).unwrap();
      const iridMat = assets
        .create(
          Materials.standard({
            baseColor: [0.88, 0.88, 0.88, 1],
            metallic: 0.96,
            roughness: 0.14,
            iridescence: 1.0,
            iridescenceIor: 2.2,
            iridescenceThicknessMinimum: 320,
            iridescenceThicknessMaximum: 320,
          }),
        )
        .unwrap();
      world.set(obj, MeshRenderer, { materials: [iridMat] }).unwrap();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 8303 }).unwrap();
      const iridShot = (await host.readbackTicket(8303)).unwrap();
      // Measure per-pixel RGB chroma across the sphere (a curved sphere sweeps across complementary
      // rainbow hues from center to rim, so per-pixel chroma captures the real interference shift).
      let maxPixelChroma = 0;
      const iridStats = diskStats(iridShot.pixels, size, size >> 1, size >> 1, size * 0.25);
      for (let y = (size >> 1) - 24; y <= (size >> 1) + 24; y++) {
        for (let x = (size >> 1) - 24; x <= (size >> 1) + 24; x++) {
          if ((x - (size >> 1)) ** 2 + (y - (size >> 1)) ** 2 > 24 * 24) continue;
          const [pr, pg, pb] = pixelAt(iridShot.pixels, size, x, y);
          const chroma = Math.max(pr, pg, pb) - Math.min(pr, pg, pb);
          if (chroma > maxPixelChroma) maxPixelChroma = chroma;
        }
      }
      expect(maxPixelChroma).toBeGreaterThan(25);
      expect(
        Math.max(iridStats.meanR, iridStats.meanG, iridStats.meanB) -
          Math.min(iridStats.meanR, iridStats.meanG, iridStats.meanB),
      ).toBeGreaterThan(8);

      // A5: Deferred `subsurface + clearcoat` must retain glossy clearcoat highlight (brighter max peak than no clearcoat).
      const sssNoCoat = assets
        .create(
          Materials.surface({
            shadingModel: 'subsurface',
            baseColor: [0.06, 0.25, 0.16, 1],
            roughness: 0.85,
            subsurfaceColor: [0.08, 0.45, 0.25],
            subsurfaceOpacity: 0.4,
          }),
        )
        .unwrap();
      const sssWithCoat = assets
        .create(
          Materials.surface({
            shadingModel: 'subsurface',
            baseColor: [0.06, 0.25, 0.16, 1],
            roughness: 0.85,
            subsurfaceColor: [0.08, 0.45, 0.25],
            subsurfaceOpacity: 0.4,
            clearcoat: 1.0,
            clearcoatRoughness: 0.04,
          }),
        )
        .unwrap();
      world.set(obj, MeshRenderer, { materials: [sssNoCoat] }).unwrap();
      host
        .renderWorld(world, {
          width: size,
          height: size,
          renderPath: 'deferred',
          readbackTicketId: 8304,
        })
        .unwrap();
      const noCoatShot = (await host.readbackTicket(8304)).unwrap();
      const noCoatPeak = diskStats(
        noCoatShot.pixels,
        size,
        size >> 1,
        size >> 1,
        size * 0.28,
      ).maxLum;

      world.set(obj, MeshRenderer, { materials: [sssWithCoat] }).unwrap();
      host
        .renderWorld(world, {
          width: size,
          height: size,
          renderPath: 'deferred',
          readbackTicketId: 8305,
        })
        .unwrap();
      const withCoatShot = (await host.readbackTicket(8305)).unwrap();
      const withCoatPeak = diskStats(
        withCoatShot.pixels,
        size,
        size >> 1,
        size >> 1,
        size * 0.28,
      ).maxLum;
      expect(withCoatPeak).toBeGreaterThan(noCoatPeak + 20);

      // A6: Signed anisotropyStrength (+0.85 vs -0.85) must produce measurably different highlight orientation.
      world
        .spawn({
          component: DirectionalLight,
          data: { direction: [0, 0, -1], color: [1, 1, 1], intensity: 4.0 },
        })
        .unwrap();
      world.set(sky, Skylight, { color: [0, 0, 0], intensity: 0 }).unwrap();
      const anisoPos = assets
        .create(
          Materials.standard({
            baseColor: [0.9, 0.9, 0.9, 1],
            metallic: 1.0,
            roughness: 0.25,
            anisotropyStrength: 0.85,
          }),
        )
        .unwrap();
      const anisoNeg = assets
        .create(
          Materials.standard({
            baseColor: [0.9, 0.9, 0.9, 1],
            metallic: 1.0,
            roughness: 0.25,
            anisotropyStrength: -0.85,
          }),
        )
        .unwrap();
      world.set(obj, MeshRenderer, { materials: [anisoPos] }).unwrap();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 8306 }).unwrap();
      const posShot = (await host.readbackTicket(8306)).unwrap();

      world.set(obj, MeshRenderer, { materials: [anisoNeg] }).unwrap();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 8307 }).unwrap();
      const negShot = (await host.readbackTicket(8307)).unwrap();

      // Compare horizontal band vs vertical band luminance across +0.85 vs -0.85:
      const horizPos = diskStats(posShot.pixels, size, (size >> 1) + 14, size >> 1, 4).meanLum;
      const vertPos = diskStats(posShot.pixels, size, size >> 1, (size >> 1) + 14, 4).meanLum;
      const horizNeg = diskStats(negShot.pixels, size, (size >> 1) + 14, size >> 1, 4).meanLum;
      const vertNeg = diskStats(negShot.pixels, size, size >> 1, (size >> 1) + 14, 4).meanLum;
      expect((horizPos - vertPos) * (horizNeg - vertNeg)).toBeLessThan(0);

      const customEnv = GpuTextures.createGraph<'env'>(assets, {
        kind: 'texture-generator',
        values: {},
        inputs: {},
        transient: {},
        outputs: {
          env: {
            shape: { viewDimension: '2d', extent: { width: 128, height: 64 } },
            format: 'rgba16float',
            colorSpace: 'linear',
            mips: { kind: 'none' },
          },
        },
        passes: [
          {
            kind: 'raster',
            program: {
              module: 'test::inline_uv_env',
              fragmentEntry: 'fs_uv',
              wgsl: /* wgsl */ `
                @fragment
                fn fs_uv(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
                  return vec4<f32>(0.5 + uv.x * 2.5, 0.3 + (1.0 - uv.y) * 1.5, 0.8, 1.0);
                }
              `,
            },
            reads: {},
            writes: ['env'],
          },
        ],
      }).unwrap();
      world
        .set(sky, Skylight, { generatedEquirect: customEnv.outputs.env, intensity: 1.0 })
        .unwrap();
      world.set(obj, MeshRenderer, { materials: [anisoPos] }).unwrap();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 8308 }).unwrap();
      const customEnvShot = (await host.readbackTicket(8308)).unwrap();
      expect(
        diskStats(customEnvShot.pixels, size, size >> 1, size >> 1, size * 0.25).meanLum,
      ).toBeGreaterThan(25);
      customEnv.dispose();

      expect(uncapturedErrors).toEqual([]);
      studioEnv.dispose();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
