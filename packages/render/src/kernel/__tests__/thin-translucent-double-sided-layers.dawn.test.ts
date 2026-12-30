// Real Dawn Metal/Vulkan GPU pixel-level regression tests for double-sided ThinTranslucent
// layer-ordered compositing:
//   1. Closed double-sided ThinTranslucent shell with asymmetric far/near radiance verifies
//      per-layer `(C * T_far + A_far) * T_near + A_near` instead of `C * T_far * T_near + A_far + A_near`.
//   2. Single-sided ThinTranslucent sheet preserves 2-pass zero-overhead rendering and exact
//      front-facing pixel equivalence with a double-sided flat sheet.
//   3. Double-sided ThinTranslucent shell nested inside an outer refractive glass shell verifies
//      that the refraction backdrop captures the complete layer-composited interior across both
//      initial admission and hot-reload material ID reuse / culling mode transitions.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createMeshBuilder } from '@forgeax/engine-geometry';
import { Materials } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import {
  Camera,
  DirectionalLight,
  MeshFilter,
  MeshRenderer,
  PointLight,
  perspective,
  TONEMAP_LINEAR,
} from '../../components/index';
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

function registerComponents(world: World): void {
  world.components.register(Transform).unwrap();
  world.components.register(Camera).unwrap();
  world.components.register(DirectionalLight).unwrap();
  world.components.register(PointLight).unwrap();
  world.components.register(MeshFilter).unwrap();
  world.components.register(MeshRenderer).unwrap();
}

function createFrontQuadMesh(halfExtent: number): MeshAsset {
  return createMeshBuilder({
    attributes: {
      position: new Float32Array([
        -halfExtent,
        -halfExtent,
        0,
        halfExtent,
        -halfExtent,
        0,
        halfExtent,
        halfExtent,
        0,
        -halfExtent,
        halfExtent,
        0,
      ]),
      normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
      uv: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
      tangent: new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
    },
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
  })
    .build()
    .unwrap();
}

function srgbByteToLinear(v: number): number {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function sampleCenterLinearRgb(
  pixels: Uint8Array,
  width: number,
  radius = 3,
): readonly [number, number, number] {
  const cx = width >> 1;
  const cy = width >> 1;
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = cy - radius; y <= cy + radius; y++) {
    for (let x = cx - radius; x <= cx + radius; x++) {
      const off = (y * width + x) * 4;
      r += srgbByteToLinear(pixels[off] ?? 0);
      g += srgbByteToLinear(pixels[off + 1] ?? 0);
      b += srgbByteToLinear(pixels[off + 2] ?? 0);
      n++;
    }
  }
  return [r / n, g / n, b / n];
}

function sampleCenterSrgb(pixels: Uint8Array, width: number): readonly [number, number, number] {
  const off = ((width >> 1) * width + (width >> 1)) * 4;
  return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0];
}

describe('Double-sided ThinTranslucent layer-ordered compositing [dawn]', {
  timeout: 120_000,
}, () => {
  it('composites a closed double-sided ThinTranslucent shell per layer: (C*T_far + A_far)*T_near + A_near', async () => {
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
      registerComponents(world);

      // Closed box centered at origin: far face at z=-0.5 (inward normal +Z), near face at z=+0.5 (+Z).
      const boxMesh = assets.create(createBoxGeometry(1.0, 1.0, 1.0).unwrap()).unwrap();

      // Chromatic near-wall transmittance: strong red transmission, heavy green/blue absorption.
      // At normal incidence (IOR 1.5, F0=0.04, coatingOpacity=0.35):
      //   T_near = (1 - 0.04) * (1 - 0.35) * [0.55, 0.18, 0.06] = [0.343, 0.112, 0.037].
      const makeShellMat = (cullMode: 'none' | 'front' | 'back') =>
        Materials.surface({
          shadingModel: 'thin-translucent',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.45,
          ior: 1.5,
          coatingOpacity: 0.35,
          surfaceCoverage: 1.0,
          transmittanceColor: [0.55, 0.18, 0.06],
          renderState: { cullMode },
        });

      const shellMat = assets.createOwned(makeShellMat('front')).unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 2.3] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
              clearColor: [0, 0, 0, 1],
              tonemap: TONEMAP_LINEAR,
              exposure: 1.0,
            },
          },
        )
        .unwrap();

      // Interior point light close to the far wall (z=-0.5) illuminating its inward-facing +Z normal
      // while lying behind the near wall's outward +Z normal (A_far >> 0, A_near == 0 from this light).
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, -0.3] } },
          {
            component: PointLight,
            data: { color: [1, 1, 1], intensity: 0.22, range: 6 },
          },
        )
        .unwrap();

      // Mild exterior front directional light so A_near > 0 is ALSO non-zero and un-attenuated by T_near.
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 3] } },
          {
            component: DirectionalLight,
            data: {
              direction: Float32Array.of(0, 0, -1),
              color: [0.25, 0.35, 1.0],
              intensity: 0.45,
            },
          },
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: boxMesh } },
          { component: MeshRenderer, data: { materials: [shellMat] } },
        )
        .unwrap();
      propagateTransforms(world);

      // 1. Far wall only (`cullMode: 'front'`): measures A_far (since C = 0).
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 9401 }).unwrap();
      const farOnly = sampleCenterLinearRgb(
        (await host.readbackTicket(9401)).unwrap().pixels,
        size,
      );

      // 2. Near wall only (`cullMode: 'back'`): measures A_near (since C = 0).
      assets.replace(shellMat, makeShellMat('back')).unwrap();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 9402 }).unwrap();
      const nearOnly = sampleCenterLinearRgb(
        (await host.readbackTicket(9402)).unwrap().pixels,
        size,
      );

      // 3. Double-sided (`cullMode: 'none'`): must match A_far * T_near + A_near (NOT A_far + A_near!).
      assets.replace(shellMat, makeShellMat('none')).unwrap();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 9403 }).unwrap();
      const doubleSided = sampleCenterLinearRgb(
        (await host.readbackTicket(9403)).unwrap().pixels,
        size,
      );

      expect(uncapturedErrors).toEqual([]);
      // Sanity: far wall is bright neutral white and unclipped in linear [0.25, 0.90]; near wall is dim blue.
      expect(farOnly[0]).toBeGreaterThan(0.25);
      expect(farOnly[0]).toBeLessThan(0.95);
      expect(farOnly[2]).toBeGreaterThan(0.25);
      expect(nearOnly[2]).toBeGreaterThan(0.01);
      expect(nearOnly[0]).toBeLessThan(farOnly[0] * 0.25);

      // Analytic T_near at normal incidence: (1 - F0) * (1 - coatingOpacity) * transmittanceColor.
      const f0 = 0.04;
      const tNear: readonly [number, number, number] = [
        (1 - f0) * (1 - 0.35) * 0.55,
        (1 - f0) * (1 - 0.35) * 0.18,
        (1 - f0) * (1 - 0.35) * 0.06,
      ];
      const expectedPerLayer = [
        farOnly[0] * tNear[0] + nearOnly[0],
        farOnly[1] * tNear[1] + nearOnly[1],
        farOnly[2] * tNear[2] + nearOnly[2],
      ] as const;

      // Exact per-layer match across R/G/B (within tight 8-bit sRGB + specular Fresnel tolerance).
      expect(Math.abs(doubleSided[0] - expectedPerLayer[0])).toBeLessThan(0.04);
      expect(Math.abs(doubleSided[1] - expectedPerLayer[1])).toBeLessThan(0.03);
      expect(Math.abs(doubleSided[2] - expectedPerLayer[2])).toBeLessThan(0.03);

      // Strictly reject the un-attenuated "multiply-all then add-all" sum (A_far + A_near).
      expect(doubleSided[0]).toBeLessThan((farOnly[0] + nearOnly[0]) * 0.55);
      expect(doubleSided[2]).toBeLessThan((farOnly[2] + nearOnly[2]) * 0.35);
      // Warm amber tint proves near wall's transmittance filtered the far wall's neutral white light.
      expect(doubleSided[0]).toBeGreaterThan(doubleSided[1] * 2.0);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('keeps single-sided ThinTranslucent sheets at 2 passes with zero extra overhead and exact flat-sheet parity', async () => {
    const { kernel, uncapturedErrors } = await createDawnKernel();
    const createMatSpy = vi.spyOn(kernel.assets, 'createMaterial');
    const size = 96;
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: size,
      height: size,
    }).unwrap();

    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      registerComponents(world);

      const bgMesh = assets.create(createFrontQuadMesh(2.4)).unwrap();
      const paneMesh = assets.create(createFrontQuadMesh(0.9)).unwrap();
      const bgMat = assets.create(Materials.unlit([0.5, 0.5, 0.5, 1])).unwrap();
      const makePaneMat = (cullMode: 'back' | 'none') =>
        Materials.surface({
          shadingModel: 'thin-translucent',
          baseColor: [0.95, 0.65, 0.25, 1],
          roughness: 0.35,
          ior: 1.52,
          coatingOpacity: 0.0,
          surfaceCoverage: 1.0,
          transmittanceColor: [0.92, 0.52, 0.04],
          renderState: { cullMode },
        });
      const paneMat = assets.createOwned(makePaneMat('back')).unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 2.2] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
              clearColor: [0, 0, 0, 1],
              tonemap: TONEMAP_LINEAR,
              exposure: 1.0,
            },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 3] } },
          {
            component: DirectionalLight,
            data: { direction: Float32Array.of(0, 0, -1), color: [1, 1, 1], intensity: 0.85 },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, -1.2] } },
          { component: MeshFilter, data: { assetHandle: bgMesh } },
          { component: MeshRenderer, data: { materials: [bgMat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: paneMesh } },
          { component: MeshRenderer, data: { materials: [paneMat] } },
        )
        .unwrap();
      propagateTransforms(world);

      createMatSpy.mockClear();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 9411 }).unwrap();
      const singleShot = (await host.readbackTicket(9411)).unwrap().pixels;
      const singleSrgb = sampleCenterSrgb(singleShot, size);
      const singleLin = sampleCenterLinearRgb(singleShot, size);

      // Single-sided ThinTranslucent allocates only its 2 canonical passes (+ 1 unlit backdrop = 3 total, NOT 5).
      const singleMatCreates = createMatSpy.mock.calls.length;
      expect(singleMatCreates).toBe(3);

      // Amber filter tints backdrop while un-tinted white specular preserves blue radiance above raw 0.5 * 0.04 = 0.02.
      expect(singleLin[0]).toBeLessThan(0.95);
      expect(singleLin[0]).toBeGreaterThan(singleLin[1]);
      expect(singleLin[1]).toBeGreaterThan(singleLin[2]);
      expect(singleLin[2]).toBeGreaterThan(0.08);

      // Switching the flat sheet to `cullMode: 'none'` hardware-culls the 2 far-face passes and
      // yields pixel-identical front-facing output.
      assets.replace(paneMat, makePaneMat('none')).unwrap();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 9412 }).unwrap();
      const doubleSrgb = sampleCenterSrgb((await host.readbackTicket(9412)).unwrap().pixels, size);

      expect(uncapturedErrors).toEqual([]);
      expect(Math.abs(singleSrgb[0] - doubleSrgb[0])).toBeLessThanOrEqual(1);
      expect(Math.abs(singleSrgb[1] - doubleSrgb[1])).toBeLessThanOrEqual(1);
      expect(Math.abs(singleSrgb[2] - doubleSrgb[2])).toBeLessThanOrEqual(1);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('refracts a nested double-sided ThinTranslucent interior through outer glass across initial load and hot-reload slot reuse', async () => {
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
      registerComponents(world);

      const innerMesh = assets.create(createBoxGeometry(0.85, 0.85, 0.85).unwrap()).unwrap();
      const outerMesh = assets.create(createBoxGeometry(1.45, 1.45, 1.45).unwrap()).unwrap();

      const makeInnerMat = (cullMode: 'none' | 'front' | 'back') =>
        Materials.surface({
          shadingModel: 'thin-translucent',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.45,
          ior: 1.5,
          coatingOpacity: 0.35,
          surfaceCoverage: 1.0,
          transmittanceColor: [0.55, 0.18, 0.06],
          queue: 3000,
          renderState: { cullMode },
        });

      const outerGlassMat = assets
        .create(
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            roughness: 0.01,
            metallic: 0.0,
            transmission: 0.96,
            ior: 1.01,
            thickness: 0.05,
            queue: 3002,
            renderState: { cullMode: 'back' },
          }),
        )
        .unwrap();

      // Allocate and retire a temporary material first so the inner material reuses a higher-generation slot.
      const primerMat = assets.createOwned(Materials.unlit([0.2, 0.2, 0.2, 1])).unwrap();
      const primerEntity = world
        .spawn(
          { component: Transform, data: { pos: [10, 10, 10] } },
          { component: MeshFilter, data: { assetHandle: innerMesh } },
          { component: MeshRenderer, data: { materials: [primerMat] } },
        )
        .unwrap();

      const innerMat = assets.createOwned(makeInnerMat('front')).unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 2.6] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
              clearColor: [0, 0, 0, 1],
              tonemap: TONEMAP_LINEAR,
              exposure: 1.0,
            },
          },
        )
        .unwrap();

      // Interior point light inside the inner thin-translucent shell: illuminates only its far wall.
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, -0.25] } },
          {
            component: PointLight,
            data: { color: [1, 1, 1], intensity: 0.22, range: 6 },
          },
        )
        .unwrap();

      const innerEntity = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: innerMesh } },
          { component: MeshRenderer, data: { materials: [innerMat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: outerMesh } },
          { component: MeshRenderer, data: { materials: [outerGlassMat] } },
        )
        .unwrap();
      propagateTransforms(world);

      // Baseline: far wall only refracted through outer glass -> full un-attenuated A_far visible.
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 9421 }).unwrap();
      const refractedFarOnly = sampleCenterLinearRgb(
        (await host.readbackTicket(9421)).unwrap().pixels,
        size,
      );

      // Retire primer entity & material so subsequent registrations exercise generation-bumped slots.
      world.despawn(primerEntity);
      assets.release(primerMat).unwrap();

      // 1. Hot-reload existing material from `front` -> `none` (4-pass double-sided split on same ID).
      assets.replace(innerMat, makeInnerMat('none')).unwrap();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 9422 }).unwrap();
      const refractedDsAfterReplace = sampleCenterLinearRgb(
        (await host.readbackTicket(9422)).unwrap().pixels,
        size,
      );

      // 2. Switch to `back` (verifies clean retirement of far-wall passes).
      assets.replace(innerMat, makeInnerMat('back')).unwrap();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 9423 }).unwrap();
      const refractedNearOnly = sampleCenterLinearRgb(
        (await host.readbackTicket(9423)).unwrap().pixels,
        size,
      );

      // 3. Hot-reload back to `none` (forces `:next` staged pass keys & second pass retirement).
      assets.replace(innerMat, makeInnerMat('none')).unwrap();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 9424 }).unwrap();
      const refractedDsSecondReload = sampleCenterLinearRgb(
        (await host.readbackTicket(9424)).unwrap().pixels,
        size,
      );

      // 4. Fresh initial admission of a brand-new double-sided material reusing the retired slot.
      world.despawn(innerEntity);
      assets.release(innerMat).unwrap();
      const dsFreshMat = assets.createOwned(makeInnerMat('none')).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: innerMesh } },
          { component: MeshRenderer, data: { materials: [dsFreshMat] } },
        )
        .unwrap();
      propagateTransforms(world);
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 9425 }).unwrap();
      const refractedDsFresh = sampleCenterLinearRgb(
        (await host.readbackTicket(9425)).unwrap().pixels,
        size,
      );

      expect(uncapturedErrors).toEqual([]);
      // 1. Outer refractive glass MUST read the inner shell's radiance (never dropped by snapshot ordering!).
      expect(refractedFarOnly[0]).toBeGreaterThan(0.22);
      expect(refractedDsAfterReplace[0]).toBeGreaterThan(0.06);
      // 2. Refracted double-sided interior MUST be attenuated by T_near (~0.34 R, ~0.04 B), not full A_far!
      const redRatio = refractedDsAfterReplace[0] / Math.max(refractedFarOnly[0], 1e-6);
      const blueRatio = refractedDsAfterReplace[2] / Math.max(refractedFarOnly[2], 1e-6);
      expect(redRatio).toBeGreaterThan(0.22);
      expect(redRatio).toBeLessThan(0.48);
      expect(blueRatio).toBeLessThan(0.14);
      // 3. Switching to `cullMode: 'back'` cleanly retires far-wall passes (near wall sees 0 from interior point light).
      expect(refractedNearOnly[0]).toBeLessThan(0.015);
      // 4. Hot-reload back to `cullMode: 'none'` (reusing material ID with `:next` staged passes) stays identical!
      expect(Math.abs(refractedDsSecondReload[0] - refractedDsAfterReplace[0])).toBeLessThan(0.015);
      expect(Math.abs(refractedDsSecondReload[2] - refractedDsAfterReplace[2])).toBeLessThan(0.015);
      // 5. Fresh initial admission on a slot-reused material handle produces the exact same layer-ordered refraction!
      expect(Math.abs(refractedDsFresh[0] - refractedDsAfterReplace[0])).toBeLessThan(0.015);
      expect(Math.abs(refractedDsFresh[2] - refractedDsAfterReplace[2])).toBeLessThan(0.015);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
