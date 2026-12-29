// Real Metal Dawn GPU verification for:
// 1. surfaceTriplanarWeights + surfacePerturbNormal (UE 5.9 PerturbNormalHQ / Mikkelsen screen-space bump)
// 2. Materials.surface({ shadingModel: 'two-sided-foliage', diffuseTransmission, diffuseTransmissionColor, surfaceWgsl })
// 3. End-to-end runtime Terrain created via Materials.standard + terrainWeightsFromSlopeHeight
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createPlaneGeometry,
  InstanceBatcher,
  meshAssetContribution,
} from '@forgeax/engine-geometry';
import { textureContribution } from '@forgeax/engine-image';
import { Materials } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { scatterOnTerrain, Terrain, terrainWeightsFromSlopeHeight } from '@forgeax/engine-terrain';
import { installTerrainAssetHooks, terrainContribution } from '@forgeax/engine-terrain/assets';
import { installTerrainRenderHostBridge } from '@forgeax/engine-terrain/render';
import { describe, expect, it } from 'vitest';
import { Camera, orthographic, perspective, TONEMAP_NONE } from '../components/camera';
import {
  AmbientOcclusion,
  DirectionalLight,
  Instances,
  MeshFilter,
  MeshRenderer,
  Skylight,
} from '../components/index';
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
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: 96,
      height: 96,
    }).unwrap();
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
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: 96,
      height: 96,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      assets.installDecoder(meshAssetContribution.kind, meshAssetContribution.decoder);
      assets.installDecoder(materialContribution.kind, materialContribution.decoder);
      assets.installDecoder(textureContribution.kind, textureContribution.decoder);
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      assets.installDecoder(terrainContribution.kind, terrainContribution.decoder);
      installTerrainAssetHooks();
      installTerrainRenderHostBridge();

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

  it('projects crisp triplanar strata on a steep cliff (vs stretched planar) with macro variation and zero GPU errors', async () => {
    const renderCliff = async (projection: 'planar' | 'triplanar', macroVariation: number) => {
      const uncapturedErrors: unknown[] = [];
      const { kernel } = await createOwnedHeadlessKernelWithDevice({
        deviceCreated(device) {
          device.addEventListener('uncapturederror', (e) => uncapturedErrors.push(e.error));
        },
      });
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        width: 96,
        height: 96,
      }).unwrap();
      try {
        const assets = new AssetRegistry();
        assets.installDecoder(meshAssetContribution.kind, meshAssetContribution.decoder);
        assets.installDecoder(materialContribution.kind, materialContribution.decoder);
        assets.installDecoder(textureContribution.kind, textureContribution.decoder);
        assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
        assets.installDecoder(terrainContribution.kind, terrainContribution.decoder);
        installTerrainAssetHooks();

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
              direction: new Float32Array([0.85, -0.45, -0.25]),
              color: new Float32Array([1, 1, 1]),
              intensity: 3.5,
            },
          })
          .unwrap();
        world
          .spawn({
            component: Skylight,
            data: { color: new Float32Array([0.2, 0.2, 0.2]), intensity: 0.25 },
          })
          .unwrap();
        // Side orthographic camera at -X looking directly along +X at the steep -X-facing cliff wall
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([-6, 8, 8]),
                quat: new Float32Array([0, -Math.SQRT1_2, 0, Math.SQRT1_2]),
              },
            },
            {
              component: Camera,
              data: {
                ...orthographic({ left: -5, right: 5, bottom: -5, top: 5, near: 0.1, far: 40 }),
                tonemap: TONEMAP_NONE,
                antialias: 0,
                bloom: 0,
              },
            },
          )
          .unwrap();

        // Horizontal-striped texture along V (y-axis in local_pos.zy): alternating bright red & bright blue bands
        const tw = 64;
        const th = 64;
        const rgba = new Uint8Array(tw * th * 4);
        for (let y = 0; y < th; y++) {
          const isBandA = ((y >> 4) & 1) === 0;
          for (let x = 0; x < tw; x++) {
            const o = (y * tw + x) * 4;
            rgba[o] = isBandA ? 240 : 25;
            rgba[o + 1] = 35;
            rgba[o + 2] = isBandA ? 25 : 240;
            rgba[o + 3] = 255;
          }
        }
        const stripeTex = assets
          .create({
            kind: 'texture',
            shape: { viewDimension: '2d', extent: { width: tw, height: th } },
            format: 'rgba8unorm-srgb',
            colorSpace: 'srgb',
            mips: { kind: 'none' },
            data: rgba,
          })
          .unwrap();
        const cliffMat = assets
          .create(
            Materials.standard({
              baseColor: [1, 1, 1, 1],
              baseColorTexture: stripeTex,
              roughness: 0.9,
            }),
          )
          .unwrap();

        // Steep cliff rising rapidly along +X (dh/dx = 4 -> ~76 degree slope facing -X)
        const columns = 16;
        const rows = 16;
        const spacing = 1;
        const heights = new Float32Array(columns * rows);
        for (let z = 0; z < rows; z++) {
          for (let x = 0; x < columns; x++) {
            heights[z * columns + x] = x <= 2 ? 0 : x >= 6 ? 16 : (x - 2) * 4;
          }
        }
        const weights = new Float32Array(columns * rows).fill(1);
        const terrainHandle = assets
          .create({
            kind: 'terrain',
            columns,
            rows,
            subsectionVertices: 16,
            spacing,
            heights,
            weights,
            layers: [
              {
                material: cliffMat,
                blend: 'weight',
                period: 4,
                projection,
                triplanarSharpness: 6,
                ...(macroVariation > 0 ? { macroPeriod: 16, macroVariation } : {}),
              },
            ],
          })
          .unwrap();

        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: Terrain, data: { asset: terrainHandle, forcedLod: 0 } },
          )
          .unwrap();

        propagateTransforms(world);
        host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 7103 }).unwrap();
        const frame = (await host.readbackTicket(7103)).unwrap();
        expect(uncapturedErrors).toEqual([]);

        // Measure vertical red-minus-blue contrast across rows of the cliff wall center column
        let minDiff = Infinity;
        let maxDiff = -Infinity;
        for (let y = 16; y < 80; y++) {
          const rowRgb = avgRgb(frame.pixels, 96, 36, y, 60, y + 1);
          const rbDiff = rowRgb[0] - rowRgb[2];
          if (rbDiff < minDiff) minDiff = rbDiff;
          if (rbDiff > maxDiff) maxDiff = rbDiff;
        }
        return { rbSpread: maxDiff - minDiff, minDiff, maxDiff, pixels: frame.pixels.slice() };
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    const planarStats = await renderCliff('planar', 0);
    const triplanarStats = await renderCliff('triplanar', 0);
    const triMacroStats = await renderCliff('triplanar', 0.45);

    // Measure differential pixel change caused by macroVariation (proves macro shader path is active!)
    let macroAbsDiff = 0;
    let diffCount = 0;
    for (let y = 16; y < 80; y++) {
      for (let x = 24; x < 72; x++) {
        const i = (y * 96 + x) * 4;
        macroAbsDiff +=
          Math.abs((triMacroStats.pixels[i] ?? 0) - (triplanarStats.pixels[i] ?? 0)) +
          Math.abs((triMacroStats.pixels[i + 1] ?? 0) - (triplanarStats.pixels[i + 1] ?? 0)) +
          Math.abs((triMacroStats.pixels[i + 2] ?? 0) - (triplanarStats.pixels[i + 2] ?? 0));
        diffCount += 3;
      }
    }
    const meanMacroDiff = macroAbsDiff / Math.max(1, diffCount);

    // Planar stretches the horizontal X/Z stripes across the cliff wall; triplanar shows bold red/blue strata vertically!
    expect(
      triplanarStats.rbSpread,
      JSON.stringify({
        planarStats: planarStats.rbSpread,
        triplanarStats: triplanarStats.rbSpread,
        triMacroStats: triMacroStats.rbSpread,
        meanMacroDiff,
      }),
    ).toBeGreaterThan(planarStats.rbSpread + 80);
    expect(triplanarStats.rbSpread).toBeGreaterThan(120);
    expect(triMacroStats.rbSpread).toBeGreaterThan(80);
    expect(meanMacroDiff).toBeGreaterThan(2);
  });

  it('renders crack-free multi-section LOD transitions and grounded scatterOnTerrain instances', async () => {
    const uncapturedErrors: unknown[] = [];
    const { kernel } = await createOwnedHeadlessKernelWithDevice({
      deviceCreated(device) {
        device.addEventListener('uncapturederror', (e) => uncapturedErrors.push(e.error));
      },
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: 128,
      height: 96,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      assets.installDecoder(meshAssetContribution.kind, meshAssetContribution.decoder);
      assets.installDecoder(materialContribution.kind, materialContribution.decoder);
      assets.installDecoder(textureContribution.kind, textureContribution.decoder);
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      assets.installDecoder(terrainContribution.kind, terrainContribution.decoder);
      installTerrainAssetHooks();
      installTerrainRenderHostBridge();

      const world = new World({ assets });
      world.components.register(Transform).unwrap();
      world.components.register(Camera).unwrap();
      world.components.register(DirectionalLight).unwrap();
      world.components.register(Skylight).unwrap();
      world.components.register(Terrain).unwrap();
      world.components.register(MeshFilter).unwrap();
      world.components.register(MeshRenderer).unwrap();
      world.components.register(Instances).unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.4, -0.85, -0.35]),
            color: new Float32Array([1, 1, 1]),
            intensity: 3.0,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.2, 0.2, 0.2]), intensity: 0.3 },
        })
        .unwrap();

      // Perspective camera pitched sharply down over a multi-section terrain where near sections are LOD 0
      // and far sections are LOD 1/2, with bright magenta clearColor so any T-junction crack glows magenta.
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([60, 22, 18]),
              quat: new Float32Array([-0.3826834, 0, 0, 0.9238795]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: 0.9, aspect: 128 / 96, near: 0.5, far: 400 }),
              clearColor: new Float32Array([1, 0, 1, 1]),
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
            baseColor: [0.12, 0.55, 0.14, 1],
            roughness: 0.9,
          }),
        )
        .unwrap();
      const yellowPropMat = assets
        .create(
          Materials.standard({
            baseColor: [0.95, 0.9, 0.08, 1],
            emissive: [0.85, 0.8, 0.05],
            emissiveIntensity: 1.0,
            roughness: 0.6,
          }),
        )
        .unwrap();

      // 4x4 sections, subsectionVertices = 16 -> 61x61 samples, spacing = 2m -> 120x120m terrain centered in X
      const subVerts = 16;
      const columns = 4 * (subVerts - 1) + 1;
      const rows = 4 * (subVerts - 1) + 1;
      const spacing = 2;
      const heights = new Float32Array(columns * rows);
      for (let z = 0; z < rows; z++) {
        for (let x = 0; x < columns; x++) {
          heights[z * columns + x] = Math.sin(x * 0.21) * 3.2 + Math.cos(z * 0.17) * 2.8;
        }
      }
      const weights = new Float32Array(columns * rows).fill(1);
      const terrainHandle = assets
        .create({
          kind: 'terrain',
          columns,
          rows,
          subsectionVertices: subVerts,
          spacing,
          heights,
          weights,
          layers: [{ material: greenMat, blend: 'weight', period: 12 }],
        })
        .unwrap();

      // Place terrain so camera at (60, 22, 18) looking along -Z looks across z = 0..-120m (all inside terrain!)
      const origin = [0, 0, -100] as const;
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([...origin]) } },
          { component: Terrain, data: { asset: terrainHandle, lod0Diameter: 1.5, forcedLod: -1 } },
        )
        .unwrap();

      // Scatter yellow prop cubes on the visible terrain via scatterOnTerrain -> InstanceBatcher -> Instances
      const terrainAsset = assets.read(terrainHandle).unwrap();
      const placements = scatterOnTerrain(terrainAsset, {
        origin,
        spacing: 8,
        seed: 99,
        bounds: { minX: 40, maxX: 80, minZ: -40, maxZ: 10 },
        yOffset: 1.2,
        scaleRange: [1.5, 2.0],
      }).unwrap();
      expect(placements.length).toBeGreaterThan(5);

      const batch = new InstanceBatcher();
      for (const p of placements) batch.add(p).unwrap();
      const propMesh = assets.create(createBoxGeometry(1.5, 2.4, 1.5).unwrap()).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: propMesh } },
          { component: MeshRenderer, data: { materials: [yellowPropMat] } },
          { component: Instances, data: batch.build() },
        )
        .unwrap();

      propagateTransforms(world);
      host.renderWorld(world, { width: 128, height: 96, readbackTicketId: 7104 }).unwrap();
      const frame = (await host.readbackTicket(7104)).unwrap();
      expect(uncapturedErrors).toEqual([]);

      // Inspect lower 65% of the frame (entirely covered by terrain across LOD seams):
      // zero magenta crack pixels (R > 200 && G < 40 && B > 200) and visible yellow scattered props (R > 180 && G > 160 && B < 90).
      let magentaCrackPixels = 0;
      let yellowPropPixels = 0;
      let greenTerrainPixels = 0;
      for (let y = 38; y < 92; y++) {
        for (let x = 8; x < 120; x++) {
          const i = (y * 128 + x) * 4;
          const r = frame.pixels[i] ?? 0;
          const g = frame.pixels[i + 1] ?? 0;
          const b = frame.pixels[i + 2] ?? 0;
          if (r > 200 && g < 40 && b > 200) magentaCrackPixels++;
          if (r > 170 && g > 150 && b < 90) yellowPropPixels++;
          if (g > r + 25 && g > b + 25) greenTerrainPixels++;
        }
      }
      expect(
        magentaCrackPixels,
        JSON.stringify({ magentaCrackPixels, yellowPropPixels, greenTerrainPixels }),
      ).toBe(0);
      expect(greenTerrainPixels).toBeGreaterThan(2000);
      expect(yellowPropPixels).toBeGreaterThan(20);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('emits terrain sections into standard-depth-prepass, invalidates velocity on LOD swap, and renders weightDetail combined with height blending', async () => {
    const uncapturedErrors: unknown[] = [];
    let depthPrepassDraws = 0;
    let depthVelocityDraws = 0;
    const { kernel } = await createOwnedHeadlessKernelWithDevice({
      deviceCreated(device) {
        device.addEventListener('uncapturederror', (e) => uncapturedErrors.push(e.error));
        const origCreate = device.createCommandEncoder.bind(device);
        device.createCommandEncoder = ((...args: Parameters<typeof origCreate>) => {
          const enc = origCreate(...args);
          const origPass = enc.beginRenderPass.bind(enc);
          enc.beginRenderPass = ((desc: GPURenderPassDescriptor) => {
            const pass = origPass(desc);
            if (
              desc.label === 'standard-depth-prepass' ||
              desc.label === 'standard-depth-velocity'
            ) {
              const bump = () => {
                if (desc.label === 'standard-depth-prepass') depthPrepassDraws += 1;
                else depthVelocityDraws += 1;
              };
              const origDrawIndexed = pass.drawIndexed.bind(pass);
              pass.drawIndexed = ((...dArgs: Parameters<typeof origDrawIndexed>) => {
                bump();
                return origDrawIndexed(...dArgs);
              }) as typeof pass.drawIndexed;
              const origDrawIndirect = pass.drawIndexedIndirect.bind(pass);
              pass.drawIndexedIndirect = ((...dArgs: Parameters<typeof origDrawIndirect>) => {
                bump();
                return origDrawIndirect(...dArgs);
              }) as typeof pass.drawIndexedIndirect;
            }
            return pass;
          }) as typeof enc.beginRenderPass;
          return enc;
        }) as typeof device.createCommandEncoder;
      },
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: 96,
      height: 96,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      assets.installDecoder(meshAssetContribution.kind, meshAssetContribution.decoder);
      assets.installDecoder(materialContribution.kind, materialContribution.decoder);
      assets.installDecoder(textureContribution.kind, textureContribution.decoder);
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      assets.installDecoder(terrainContribution.kind, terrainContribution.decoder);
      installTerrainAssetHooks();
      installTerrainRenderHostBridge();

      const world = new World({ assets });
      world.components.register(Transform).unwrap();
      world.components.register(Camera).unwrap();
      world.components.register(AmbientOcclusion).unwrap();
      world.components.register(DirectionalLight).unwrap();
      world.components.register(Skylight).unwrap();
      world.components.register(Terrain).unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.5, -0.8, -0.3]),
            color: new Float32Array([1, 1, 1]),
            intensity: 3.0,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.3, 0.35, 0.4]), intensity: 0.4 },
        })
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([14, 18, 14]),
              quat: new Float32Array([-Math.SQRT1_2, 0, 0, Math.SQRT1_2]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: 0.9, aspect: 1, near: 0.5, far: 200 }),
              clearColor: new Float32Array([1, 0, 1, 1]),
              tonemap: TONEMAP_NONE,
              antialias: 4,
              bloom: 0,
            },
          },
          { component: AmbientOcclusion, data: { enabled: true, radius: 1.5, intensity: 0.8 } },
        )
        .unwrap();

      const grassMat = assets
        .create(Materials.standard({ baseColor: [0.22, 0.52, 0.18, 1], roughness: 0.9 }))
        .unwrap();
      const rockMat = assets
        .create(Materials.standard({ baseColor: [0.46, 0.42, 0.38, 1], roughness: 0.85 }))
        .unwrap();
      const linearTex = (fill: number) =>
        assets
          .create({
            kind: 'texture',
            shape: { viewDimension: '2d', extent: { width: 4, height: 4 } },
            format: 'rgba8unorm',
            colorSpace: 'linear',
            mips: { kind: 'none' },
            data: new Uint8Array(64).fill(fill),
          })
          .unwrap();
      const heightTex = linearTex(190);
      const detailTex = linearTex(148);

      const subVerts = 8;
      const columns = 2 * (subVerts - 1) + 1;
      const rows = 2 * (subVerts - 1) + 1;
      const heights = new Float32Array(columns * rows).fill(0);
      const weights = new Float32Array(columns * rows * 2);
      for (let i = 0; i < columns * rows; i++) {
        weights[i * 2] = 0.55;
        weights[i * 2 + 1] = 0.45;
      }
      const terrainHandle = assets
        .create({
          kind: 'terrain',
          columns,
          rows,
          subsectionVertices: subVerts,
          spacing: 2,
          heights,
          weights,
          weightDetail: { texture: detailTex, period: 10, strength: 1.2 },
          layers: [
            { material: grassMat, blend: 'weight', period: 6 },
            {
              material: rockMat,
              blend: 'height',
              height: heightTex,
              heightRange: [0.1, 0.9],
              period: 6,
              projection: 'triplanar',
              macroPeriod: 18,
              macroVariation: 0.35,
            },
          ],
        })
        .unwrap();

      const terrainEntity = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: Terrain, data: { asset: terrainHandle, forcedLod: 0 } },
        )
        .unwrap();

      propagateTransforms(world);
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 7105 }).unwrap();
      const frame = (await host.readbackTicket(7105)).unwrap();
      const center = avgRgb(frame.pixels, 96, 24, 24, 72, 72);
      expect(uncapturedErrors).toEqual([]);
      expect(depthPrepassDraws).toBeGreaterThanOrEqual(4);
      expect(depthVelocityDraws).toBe(0);
      expect(center[1]).toBeGreaterThan(25);

      // Swapping LOD routes the changed terrain sections through standard-depth-velocity (INVALID_MOTION)
      world.set(terrainEntity, Terrain, { asset: terrainHandle, forcedLod: 1 }).unwrap();
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 7106 }).unwrap();
      await host.readbackTicket(7106);
      expect(uncapturedErrors).toEqual([]);
      expect(depthVelocityDraws).toBeGreaterThanOrEqual(4);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('evaluates custom terrain surfaceWgsl with terrainLayerWeight, surfaceParams, and elapsed time', async () => {
    const uncapturedErrors: unknown[] = [];
    const { kernel } = await createOwnedHeadlessKernelWithDevice({
      deviceCreated(device) {
        device.addEventListener('uncapturederror', (e) => uncapturedErrors.push(e.error));
      },
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: 96,
      height: 96,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      assets.installDecoder(materialContribution.kind, materialContribution.decoder);
      assets.installDecoder(textureContribution.kind, textureContribution.decoder);
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      assets.installDecoder(terrainContribution.kind, terrainContribution.decoder);
      installTerrainAssetHooks();
      installTerrainRenderHostBridge();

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
            intensity: 0.25,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.1, 0.1, 0.1]), intensity: 0.1 },
        })
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([6, 10, 6]),
              quat: new Float32Array([-Math.SQRT1_2, 0, 0, Math.SQRT1_2]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: 0.9, aspect: 1, near: 0.1, far: 100 }),
              clearColor: new Float32Array([0, 0, 0, 1]),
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
            baseColor: [0.05, 0.35, 0.05, 1],
            emissive: [0.0, 0.45, 0.0],
            emissiveIntensity: 1,
            roughness: 0.9,
          }),
        )
        .unwrap();
      const darkRockMat = assets
        .create(
          Materials.standard({
            baseColor: [0.08, 0.08, 0.1, 1],
            roughness: 0.85,
          }),
        )
        .unwrap();

      const n = 4;
      const heights = new Float32Array(n * n).fill(0);
      const weights = new Float32Array(n * n * 2);
      for (let z = 0; z < n; z++) {
        for (let x = 0; x < n; x++) {
          const i = (z * n + x) * 2;
          const isRight = x >= 2;
          weights[i] = isRight ? 0 : 1;
          weights[i + 1] = isRight ? 1 : 0;
        }
      }

      const surfaceWgsl = /* wgsl */ `
fn evaluate_terrain_surface(in: TerrainSurfaceInput, base: TerrainSurface) -> TerrainSurface {
  var out = base;
  let w1 = terrainLayerWeight(in, 1);
  let pulse = abs(sin(in.time));
  out.emissive = out.emissive + vec3<f32>(in.params.x * 1.1, 0.0, pulse * 1.1) * w1;
  return out;
}`;

      const terrainHandle = assets
        .create({
          kind: 'terrain',
          columns: n,
          rows: n,
          subsectionVertices: n,
          spacing: 4,
          heights,
          weights,
          materialEncoding: { kind: 'ids', maxWeightError: 0.01 },
          layers: [
            { material: greenMat, blend: 'weight', period: 8 },
            { material: darkRockMat, blend: 'weight', period: 8 },
          ],
          surfaceWgsl,
          surfaceParams: [1, 0, 0, 0],
        })
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: Terrain, data: { asset: terrainHandle, forcedLod: 0 } },
        )
        .unwrap();

      propagateTransforms(world);

      // Frame 1: time = 0, params.x = 1 -> left half green, right half glowing red
      host
        .renderWorld(world, { width: 96, height: 96, elapsedSeconds: 0, readbackTicketId: 7107 })
        .unwrap();
      const f1 = (await host.readbackTicket(7107)).unwrap();
      const f1Left = avgRgb(f1.pixels, 96, 12, 32, 34, 64);
      const f1Right = avgRgb(f1.pixels, 96, 62, 32, 84, 64);
      expect(uncapturedErrors).toEqual([]);
      expect(f1Left[1]).toBeGreaterThan(f1Left[0] + 40);
      expect(f1Right[0]).toBeGreaterThan(150);
      expect(f1Right[2]).toBeLessThan(50);

      // Frame 2: advance elapsedSeconds to pi/2 (sin = 1) without asset mutation -> right half adds blue
      host
        .renderWorld(world, {
          width: 96,
          height: 96,
          elapsedSeconds: Math.PI / 2,
          readbackTicketId: 7108,
        })
        .unwrap();
      const f2 = (await host.readbackTicket(7108)).unwrap();
      const f2Right = avgRgb(f2.pixels, 96, 62, 32, 84, 64);
      expect(uncapturedErrors).toEqual([]);
      expect(f2Right[0]).toBeGreaterThan(150);
      expect(f2Right[2]).toBeGreaterThan(150);

      // Frame 3: update surfaceParams.x -> 0 -> right half loses red, stays blue
      assets.update(terrainHandle, { surfaceParams: [0, 0, 0, 0] }).unwrap();
      host
        .renderWorld(world, {
          width: 96,
          height: 96,
          elapsedSeconds: Math.PI / 2,
          readbackTicketId: 7109,
        })
        .unwrap();
      const f3 = (await host.readbackTicket(7109)).unwrap();
      const f3Right = avgRgb(f3.pixels, 96, 62, 32, 84, 64);
      expect(uncapturedErrors).toEqual([]);
      expect(f3Right[0]).toBeLessThan(60);
      expect(f3Right[2]).toBeGreaterThan(150);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('renders baked Terrain splat layers and custom surfaceWgsl accurately under Deferred rendering (no weight-map albedo leakage)', async () => {
    const uncapturedErrors: unknown[] = [];
    const { kernel } = await createOwnedHeadlessKernelWithDevice({
      deviceCreated(device) {
        device.addEventListener('uncapturederror', (e) => uncapturedErrors.push(e.error));
      },
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: 96,
      height: 96,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      assets.installDecoder(meshAssetContribution.kind, meshAssetContribution.decoder);
      assets.installDecoder(materialContribution.kind, materialContribution.decoder);
      assets.installDecoder(textureContribution.kind, textureContribution.decoder);
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      assets.installDecoder(terrainContribution.kind, terrainContribution.decoder);
      installTerrainAssetHooks();
      installTerrainRenderHostBridge();

      const world = new World({ assets });
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0, -1, 0]),
            color: new Float32Array([1, 1, 1]),
            intensity: 3,
          },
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

      // Layer 0 = GREEN, Layer 1 = BLUE. If Deferred G-buffer fell back to the standard shader,
      // weightTexKey (R = layer0, G = layer1) would render left as RED and right as GREEN.
      const greenMat = assets
        .create(
          Materials.standard({
            baseColor: [0.05, 0.85, 0.05, 1],
            emissive: [0.04, 0.5, 0.04],
            emissiveIntensity: 1,
            roughness: 0.85,
          }),
        )
        .unwrap();
      const blueMat = assets
        .create(
          Materials.standard({
            baseColor: [0.05, 0.08, 0.88, 1],
            emissive: [0.04, 0.06, 0.55],
            emissiveIntensity: 1,
            roughness: 0.85,
          }),
        )
        .unwrap();

      const columns = 5;
      const rows = 5;
      const spacing = 2;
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
            { material: blueMat, blend: 'weight', period: 4 },
          ],
          surfaceWgsl: `fn evaluate_terrain_surface(in: TerrainSurfaceInput, base: TerrainSurface) -> TerrainSurface {
            var out = base;
            let w1 = terrainLayerWeight(in, 1);
            out.emissive = out.emissive + vec3<f32>(0.0, 0.0, 0.35 * w1);
            return out;
          }`,
        })
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([-4, 0, -4]) } },
          { component: Terrain, data: { asset: terrainHandle, forcedLod: 0 } },
        )
        .unwrap();

      propagateTransforms(world);
      host
        .renderWorld(world, {
          width: 96,
          height: 96,
          renderPath: 'deferred',
          readbackTicketId: 7110,
        })
        .unwrap();
      const frame = (await host.readbackTicket(7110)).unwrap();

      const leftLow = avgRgb(frame.pixels, 96, 8, 24, 30, 72);
      const rightHigh = avgRgb(frame.pixels, 96, 66, 24, 88, 72);
      expect(uncapturedErrors).toEqual([]);
      expect(leftLow[1], JSON.stringify({ leftLow, rightHigh })).toBeGreaterThan(leftLow[0] * 2);
      expect(leftLow[1], JSON.stringify({ leftLow, rightHigh })).toBeGreaterThan(leftLow[2] * 2);
      expect(rightHigh[2], JSON.stringify({ leftLow, rightHigh })).toBeGreaterThan(
        rightHigh[0] * 2,
      );
      expect(rightHigh[2], JSON.stringify({ leftLow, rightHigh })).toBeGreaterThan(
        rightHigh[1] * 2,
      );
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
