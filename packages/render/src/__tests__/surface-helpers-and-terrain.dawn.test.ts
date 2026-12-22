// Real Metal Dawn GPU verification for:
// 1. surfaceTriplanarWeights + surfacePerturbNormal (UE 5.9 PerturbNormalHQ / Mikkelsen screen-space bump)
// 2. Materials.surface({ shadingModel: 'two-sided-foliage', diffuseTransmission, diffuseTransmissionColor, surfaceWgsl })
// 3. End-to-end runtime Terrain created via Materials.standard + terrainWeightsFromSlopeHeight
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { terrainContribution } from '@forgeax/engine-assets-runtime/terrain';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry, meshAssetContribution } from '@forgeax/engine-geometry';
import { textureContribution } from '@forgeax/engine-image';
import { Materials } from '@forgeax/engine-render-kernel';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { Terrain, terrainWeightsFromSlopeHeight } from '@forgeax/engine-terrain';
import { describe, expect, it } from 'vitest';
import { Camera, orthographic, TONEMAP_NONE } from '../components/camera';
import { DirectionalLight, MeshFilter, MeshRenderer, Skylight } from '../components/index';
import { materialContribution, samplerContribution } from '../index';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';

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

describe('surfacePerturbNormal, surfaceTriplanarWeights, unified Materials.surface, and runtime Terrain [dawn]', () => {
  it('perturbs normals directionally via surfacePerturbNormal and compiles two-sided-foliage with top-level diffuseTransmission + surfaceWgsl', async () => {
    const uncapturedErrors: unknown[] = [];
    const { kernel } = await createOwnedHeadlessKernelWithDevice({
      deviceCreated(device) {
        device.addEventListener('uncapturederror', (e) => uncapturedErrors.push(e.error));
      },
    });
    const host = KernelRenderHost.create(kernel, { width: 96, height: 96 }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      world.components.register(Transform).unwrap();
      world.components.register(Camera).unwrap();
      world.components.register(DirectionalLight).unwrap();
      world.components.register(Skylight).unwrap();
      world.components.register(MeshFilter).unwrap();
      world.components.register(MeshRenderer).unwrap();

      // Side light shining from (+X, +Z) toward (-X, -Z): a vertical XY wall (normal +Z)
      // tilting toward +X (normal.x > 0) becomes BRIGHTER; tilting toward -X (normal.x < 0) DARKER.
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.8, 0.0, -0.6]),
            color: new Float32Array([1, 1, 1]),
            intensity: 4.0,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.05, 0.05, 0.05]), intensity: 0.05 },
        })
        .unwrap();
      // Camera looking straight down -Z at the vertical XY plane (normal +Z)
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 6]),
            },
          },
          {
            component: Camera,
            data: {
              ...orthographic({ left: -2, right: 2, bottom: -2, top: 2, near: 0.1, far: 20 }),
              tonemap: TONEMAP_NONE,
              antialias: 0,
              bloom: 0,
            },
          },
        )
        .unwrap();

      const planeMesh = assets.create(createPlaneGeometry(4, 4).unwrap()).unwrap();
      // Left half (x < 0): height = +x (ramp rising toward +X => perturbed normal tilts toward -X => DARKER)
      // Right half (x > 0): height = -x (ramp rising toward -X => perturbed normal tilts toward +X => BRIGHTER)
      const perturbMat = assets
        .create(
          Materials.surface({
            shadingModel: 'two-sided-foliage',
            diffuseTransmission: 0.65,
            diffuseTransmissionColor: [0.3, 0.7, 0.2],
            surfaceWgsl: /* wgsl */ `
              fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
                var s = default_surface_data(input);
                let tw = surfaceTriplanarWeights(input.vertexNormalWS, 4.0);
                // Vertical +Z plane => tw.z ~= 1.0, tw.x + tw.y + tw.z == 1.0
                let wSum = tw.x + tw.y + tw.z;
                let h = select(-input.positionWS.x, input.positionWS.x, input.positionWS.x < 0.0);
                s.baseColor = vec3<f32>(0.65 * wSum, 0.65 * tw.z, 0.65 * wSum);
                s.roughness = 0.9;
                s.metallic = 0.0;
                s.normalWS = surfacePerturbNormal(input.vertexNormalWS, input.positionWS, h, 0.85);
                return s;
              }
            `,
          }),
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: planeMesh } },
          { component: MeshRenderer, data: { materials: [perturbMat] } },
        )
        .unwrap();

      propagateTransforms(world);
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 7101 }).unwrap();
      const frame = (await host.readbackTicket(7101)).unwrap();

      const leftHalf = avgRgb(frame.pixels, 96, 12, 24, 38, 72);
      const rightHalf = avgRgb(frame.pixels, 96, 58, 24, 84, 72);
      expect(uncapturedErrors).toEqual([]);
      // Right half normal tilts toward +X (facing light) so it must be clearly brighter than left half
      expect(rightHalf[0], JSON.stringify({ leftHalf, rightHalf })).toBeGreaterThan(
        leftHalf[0] + 40,
      );
      // Green channel verifies surfaceTriplanarWeights(vec3(0,1,0), 4.0).y ~= 1.0
      expect(rightHalf[1], JSON.stringify({ rightHalf })).toBeGreaterThan(rightHalf[0] * 0.9);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('renders a multi-layer runtime Terrain built with Materials.standard and terrainWeightsFromSlopeHeight', async () => {
    const uncapturedErrors: unknown[] = [];
    const { kernel } = await createOwnedHeadlessKernelWithDevice({
      deviceCreated(device) {
        device.addEventListener('uncapturederror', (e) => uncapturedErrors.push(e.error));
      },
    });
    const host = KernelRenderHost.create(kernel, { width: 96, height: 96 }).unwrap();
    try {
      const assets = new AssetRegistry();
      assets.installDecoder(meshAssetContribution.kind, meshAssetContribution.decoder);
      assets.installDecoder(materialContribution.kind, materialContribution.decoder);
      assets.installDecoder(textureContribution.kind, textureContribution.decoder);
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      assets.installDecoder(terrainContribution.kind, terrainContribution.decoder);

      const world = new World({ assets });
      world.components.register(Transform).unwrap();
      world.components.register(Camera).unwrap();
      world.components.register(DirectionalLight).unwrap();
      world.components.register(Skylight).unwrap();
      world.components.register(Terrain).unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0, -1, 0]),
            color: new Float32Array([1, 1, 1]),
            intensity: 3.0,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.2, 0.2, 0.2]), intensity: 0.2 },
        })
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 20, 0]),
              quat: new Float32Array([-Math.SQRT1_2, 0, 0, Math.SQRT1_2]),
            },
          },
          {
            component: Camera,
            data: {
              ...orthographic({ left: -4, right: 4, bottom: -4, top: 4, near: 0.1, far: 50 }),
              tonemap: TONEMAP_NONE,
              antialias: 0,
              bloom: 0,
            },
          },
        )
        .unwrap();

      const greenMat = assets
        .create(
          Materials.standard({
            baseColor: [0.05, 0.85, 0.05, 1],
            emissive: [0.05, 0.7, 0.05],
            emissiveIntensity: 1,
            roughness: 0.85,
          }),
        )
        .unwrap();
      const redMat = assets
        .create(
          Materials.standard({
            baseColor: [0.85, 0.05, 0.05, 1],
            emissive: [0.7, 0.05, 0.05],
            emissiveIntensity: 1,
            roughness: 0.85,
          }),
        )
        .unwrap();

      const columns = 5;
      const rows = 5;
      const spacing = 2;
      // Left side (x < 2) low (h = 0 -> greenMat); right side (x > 2) high (h = 6 -> redMat)
      const heights = new Float32Array(columns * rows);
      for (let z = 0; z < rows; z++) {
        for (let x = 0; x < columns; x++) {
          heights[z * columns + x] = x < 2 ? 0 : x === 2 ? 3 : 6;
        }
      }
      const weights = terrainWeightsFromSlopeHeight({
        columns,
        rows,
        spacing,
        heights,
        rules: [
          { maxHeight: 2.5, heightBlend: 0.5 },
          { minHeight: 3.5, heightBlend: 0.5 },
        ],
      }).unwrap();

      const terrainHandle = assets
        .create({
          kind: 'terrain',
          columns,
          rows,
          subsectionVertices: 2,
          spacing,
          heights,
          weights,
          layers: [
            { material: greenMat, blend: 'weight', period: 4 },
            { material: redMat, blend: 'weight', period: 4 },
          ],
        })
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([-4, 0, -4]) } },
          { component: Terrain, data: { asset: terrainHandle, forcedLod: 0 } },
        )
        .unwrap();

      propagateTransforms(world);
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 7102 }).unwrap();
      const frame = (await host.readbackTicket(7102)).unwrap();

      const leftLow = avgRgb(frame.pixels, 96, 8, 24, 30, 72);
      const rightHigh = avgRgb(frame.pixels, 96, 66, 24, 88, 72);
      expect(uncapturedErrors).toEqual([]);
      expect(leftLow[1], JSON.stringify({ leftLow, rightHigh })).toBeGreaterThan(leftLow[0] * 2);
      expect(rightHigh[0], JSON.stringify({ leftLow, rightHigh })).toBeGreaterThan(
        rightHigh[1] * 2,
      );
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
