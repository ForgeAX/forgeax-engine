import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createSphereGeometry } from '@forgeax/engine-geometry';
import { textureContribution } from '@forgeax/engine-image';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  TONEMAP_NONE,
} from '../../index';
import { createKernelRenderHost } from '../kernel-render-host';

function samplePixel(
  pixels: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const i = (y * width + x) * 4;
  return [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0, pixels[i + 3] ?? 0];
}

describe('KernelRenderHost Wave 6 parity (ViewportOutput, 2D Sprites, Custom WGSL Surface & GpuTexture)', () => {
  it('renders ViewportOutputMode (base-color, world-normal, metallic, roughness, depth, overview, lit) on Metal GPU', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
    const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const sphere = assets.create(createSphereGeometry(1, 24, 16).unwrap()).unwrap();
      const surface = {
        baseColor: [0.9, 0.1, 0.1, 1] as const,
        metallic: 0.85,
        roughness: 0.25,
      };
      const mat = assets.create(Materials.standard(surface)).unwrap();
      const nearSphere = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          { component: MeshFilter, data: { assetHandle: sphere } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      // Secondary far sphere outside the near sphere's silhouette (x=119 vs near sphere edge x=112)
      // to verify Reverse-Z depth monotonicity (near bright, far darker).
      world.spawn(
        {
          component: Transform,
          data: { pos: [6.8, 0, -16], quat: [0, 0, 0, 1], scale: [2.5, 2.5, 2.5] },
        },
        { component: MeshFilter, data: { assetHandle: sphere } },
        { component: MeshRenderer, data: { materials: [mat] } },
      );
      world.spawn({
        component: DirectionalLight,
        data: {
          direction: [-0.4, -0.5, -0.8],
          color: [1, 1, 1],
          intensity: 2.5,
          castShadow: false,
        },
      });
      const cameraEnt = world
        .spawn(
          {
            component: Transform,
            data: { pos: [0, 0, 3.2], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 50 }),
              tonemap: TONEMAP_NONE,
            },
          },
        )
        .unwrap();

      const renderMode = async (
        mode: Parameters<typeof host.setViewportOutputMode>[0],
        ticketId: number,
      ) => {
        const insp = host.setViewportOutputMode(mode);
        expect(insp.effectiveMode).toBe(mode);
        const sub = host.renderWorld(world, {
          width: 128,
          height: 128,
          readbackTicketId: ticketId,
        });
        if (!sub.ok) throw new Error(`renderWorld(${mode}) failed: ${JSON.stringify(sub.error)}`);
        const rb = await host.readbackTicket(ticketId);
        expect(rb.ok).toBe(true);
        return rb.unwrap().pixels;
      };

      const baseColorPx = await renderMode('base-color', 601);
      const [br, bg, bb] = samplePixel(baseColorPx, 128, 64, 64);
      expect(br).toBeGreaterThan(200);
      expect(bg).toBeLessThan(120);
      expect(bb).toBeLessThan(120);

      const normalPx = await renderMode('world-normal', 602);
      const [nr, ng, nb] = samplePixel(normalPx, 128, 64, 64);
      // Center of sphere facing +Z camera => world normal ~(0, 0, +1) => RGB ~(128, 128, 255).
      expect(nb).toBeGreaterThan(220);
      expect(Math.abs(nr - 128)).toBeLessThan(35);
      expect(Math.abs(ng - 128)).toBeLessThan(35);

      const metalPx = await renderMode('metallic', 603);
      const [mr, mg, mb] = samplePixel(metalPx, 128, 64, 64);
      expect(mr).toBeGreaterThan(190);
      expect(Math.abs(mr - mg)).toBeLessThan(8);
      expect(Math.abs(mr - mb)).toBeLessThan(8);

      const roughPx = await renderMode('roughness', 604);
      const [rr] = samplePixel(roughPx, 128, 64, 64);
      expect(rr).toBeGreaterThan(40);
      expect(rr).toBeLessThan(100);

      const depthPx = await renderMode('depth', 605);
      const [nearDr] = samplePixel(depthPx, 128, 64, 64);
      const [farDr] = samplePixel(depthPx, 128, 119, 64);
      expect(nearDr).toBeGreaterThan(170);
      expect(farDr).toBeGreaterThan(40);
      expect(farDr).toBeLessThan(150);
      expect(nearDr - farDr).toBeGreaterThan(50);

      const overviewPx = await renderMode('overview', 606);
      // Tile (1,0) is BASE (red sphere center at x~64, y~21); Tile (2,0) is NORM (blue center at x~106, y~21).
      const [obR, , obB] = samplePixel(overviewPx, 128, 64, 21);
      const [, , onB] = samplePixel(overviewPx, 128, 106, 21);
      expect(obR).toBeGreaterThan(180);
      expect(obR - obB).toBeGreaterThan(80);
      expect(onB).toBeGreaterThan(200);

      // Verify all DynamicGi diagnostic modes (including 3D RC spheres, surface RC, and 2D RC atlas)
      // render cleanly even with dummy fallback bindings when DynamicGi is inactive.
      for (const [idx, diagMode] of (
        [
          'indirect-gi',
          'reflections',
          'screen-probes',
          'radiance-cache',
          'radiance-cache-surface',
          'radiance-cache-atlas',
        ] as const
      ).entries()) {
        const px = await renderMode(diagMode, 608 + idx);
        expect(px.byteLength).toBe(128 * 128 * 4);
      }

      // With DynamicGi inactive, gi-history reads 0 accumulated frames -> red/orange fresh heatmap on sphere.
      const giHistPx = await renderMode('gi-history', 615);
      const [ghR, ghG, ghB] = samplePixel(giHistPx, 128, 64, 64);
      expect(ghR).toBeGreaterThan(180);
      expect(ghR - ghB).toBeGreaterThan(120);
      expect(ghG).toBeLessThan(120);

      // Capture manual-exposure lighting-only baseline before enabling AutoExposure.
      const loManualPx = await renderMode('lighting-only', 616);
      const [loManualR] = samplePixel(loManualPx, 128, 64, 64);

      // The direct light has no ambient term. Changing material AO alone
      // must not mask the already shaded color in the lighting preview.
      assets.installDecoder(textureContribution.kind, textureContribution.decoder);
      const texture = assets
        .create({
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
          format: 'rgba8unorm',
          mips: { kind: 'generate' },
          data: new Uint8Array([0, 0, 0, 255]),
          colorSpace: 'linear',
        })
        .unwrap();
      const occluded = assets
        .create(
          Materials.standard({
            ...surface,
            occlusionTexture: { texture },
          }),
        )
        .unwrap();
      const openAo = await renderMode('material-ao', 622);
      expect(samplePixel(openAo, 128, 64, 64)[0]).toBe(255);
      world.set(nearSphere, MeshRenderer, { materials: [occluded] }).unwrap();
      const materialAo = await renderMode('material-ao', 620);
      expect(samplePixel(materialAo, 128, 64, 64)[0]).toBe(0);
      const direct = await renderMode('lighting-only', 621);
      expect(loManualR).toBeGreaterThan(0);
      expect(samplePixel(direct, 128, 64, 64)[0]).toBe(loManualR);
      world.set(nearSphere, MeshRenderer, { materials: [mat] }).unwrap();

      // Move camera horizontally and verify velocity visualizer shows motion on the sphere.
      world.set(cameraEnt, Transform, {
        pos: [0.35, 0, 3.2],
        quat: [0, 0, 0, 1],
        scale: [1, 1, 1],
      });
      propagateTransforms(world).unwrap();
      const velPx = await renderMode('velocity', 617);
      const [vR, vG, vB] = samplePixel(velPx, 128, 64, 64);
      expect(Math.max(vR, vG, vB)).toBeGreaterThan(30);

      // Verify AutoExposure decoupling:
      // 1. Non-photometric views (gi-history) bypass AE and stay un-clipped red/orange.
      // 2. Photometric views (lighting-only) consume adapted AE from real lit HDR.
      host.enableAutoExposure({ mode: 'auto', minBrightness: -8, maxBrightness: 10, fallback: 32 });
      const giHistAutoPx = await renderMode('gi-history', 618);
      const [ghaR, ghaG, ghaB] = samplePixel(giHistAutoPx, 128, 64, 64);
      expect(ghaR).toBeGreaterThan(180);
      expect(ghaG).toBeLessThan(120);
      expect(ghaB).toBeLessThan(120);

      const loAutoPx = await renderMode('lighting-only', 619);
      const [loAutoR] = samplePixel(loAutoPx, 128, 64, 64);
      expect(loAutoR).toBeGreaterThan(loManualR + 20);

      const litPx = await renderMode('lit', 607);
      const [lr] = samplePixel(litPx, 128, 64, 64);
      expect(lr).toBeGreaterThan(60);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
