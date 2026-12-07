// Wave M2B-3 Dawn Metal GPU E2E parity tests for advanced subsystems on KernelRenderHost:
//   1. WaterAdvanced: underwater Beer-Lambert absorption + caustics + meniscus vs dry baseline
//   2. VolumetricCloudLayer + PCSS contact shadow rendering on Metal GPU
//   3. Hardware MRT Weighted Blended OIT order independence ([red, blue] == [blue, red])
//   4. Subsurface Scattering + StereoCamera side-by-side dual-eye composite on Metal GPU

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createPlaneGeometry,
  createPrimitiveMesh,
} from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { createRenderKernel } from '@forgeax/engine-render-kernel';
import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { propagateTransforms, Transform, WaterBodyInstance } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import {
  type MaterialAsset,
  type MaterialRenderState,
  ok,
  RenderQueue,
  type WaterBodyAsset,
} from '@forgeax/engine-types';
import { cookWaterAsset } from '@forgeax/engine-water';
import { describe, expect, it } from 'vitest';
import { oitComposite } from '../../__tests__/oit-reference.fixture';
import {
  Camera,
  perspective,
  TRANSPARENCY_SORTED,
  TRANSPARENCY_WEIGHTED_BLENDED,
} from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { DirectionalShadowFilterValue } from '../../components/directional-shadow-filter';
import { Fog } from '../../components/fog';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Skylight } from '../../components/skylight';
import { StereoCamera, StereoLayoutValue } from '../../components/stereo-camera';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import { samplerContribution } from '../../index';
import { Materials } from '../../materials';
import { KernelRenderHost } from '../kernel-render-host';

const SINGLE_LAYER_MEDIUM_SURFACE_EXAMPLE = {
  kind: 'material',
  surface: {
    model: 'single-layer-medium',
    module: 'game::water_surface_a',
    dynamicInput: {
      name: 'waterEvents',
      fields: [
        { name: 'position', type: 'vec3<f32>' },
        { name: 'time', type: 'f32' },
        { name: 'eventId', type: 'u32' },
      ],
      maxRecords: 64,
      maxDomains: 8,
      maxPageBytes: 2048,
      maxBindings: 1,
      maxEventsPerSample: 8,
    },
  },
  passes: [{ name: 'color', program: { module: 'forgeax::single-layer-medium' } }],
  parameters: [],
  values: {},
} as const;

async function createDawnKernel() {
  const adapter = (await webgpuRhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  return (
    await createRenderKernel({
      device,
      createShaderModuleImmediate: (d, desc) => createShaderModuleImmediate(d, desc),
    })
  ).unwrap();
}

function makeOceanAsset(baseHeightM = 0): WaterBodyAsset {
  const mkPt = (inputKey: number, x: number, z: number) => ({
    inputKey,
    interpolationMode: 'linear' as const,
    rotationQuat: [0, 0, 0, 1] as const,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 8,
    depthM: 4,
    velocityMPerSec: 0,
    audioIntensity: 0,
  });
  return {
    kind: 'water-body',
    type: 'ocean',
    spline: {
      closed: true,
      points: [mkPt(0, -32, -32), mkPt(1, 32, -32), mkPt(2, 32, 32), mkPt(3, -32, 32)],
      interpolationVersion: 'water-spline/2',
    },
    baseHeightM,
    overlapPriority: 0,
    maxWaveHeightM: 0.25,
    surfaceMaterialGuid: '00000000-0000-0000-0000-000000000001',
    flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
    collision: { type: 'none', enabled: false },
    queryFootprint: [
      [-32, -32],
      [32, -32],
      [32, 32],
      [-32, 32],
    ],
    oceanExtentM: [64, 64],
    oceanCenterM: [0, 0],
  };
}

function meanRgb(pixels: Uint8Array): readonly [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  const n = pixels.length >>> 2;
  for (let i = 0; i < pixels.length; i += 4) {
    r += pixels[i] ?? 0;
    g += pixels[i + 1] ?? 0;
    b += pixels[i + 2] ?? 0;
  }
  return n > 0 ? [r / n, g / n, b / n] : [0, 0, 0];
}

describe('KernelRenderHost Wave M2B-3 Advanced Subsystems [dawn-metal-gpu]', () => {
  it('renders WaterAdvanced underwater Beer-Lambert optics and caustics on Metal GPU', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const sandMat = assets
        .create(Materials.standard({ baseColor: [0.85, 0.78, 0.62, 1], roughness: 0.8 }))
        .unwrap();
      const oceanHandle = assets.create(makeOceanAsset(0)).unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.3, -0.85, -0.4]),
            color: new Float32Array([1, 0.98, 0.92]),
            intensity: 2.5,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.7, 0.8, 0.95]), intensity: 0.9 },
        })
        .unwrap();
      // Seabed slab at y = -3.
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, -3.2, 0]),
              scale: new Float32Array([30, 0.4, 30]),
            },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [sandMat] } },
        )
        .unwrap();

      const eye: [number, number, number] = [0, -1.6, 5];
      const target: [number, number, number] = [0, -2.5, 0];
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
              clearColor: new Float32Array([0.6, 0.5, 0.4, 1]),
            },
          },
        )
        .unwrap();

      // Dry baseline without water body.
      host
        .renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.5, readbackTicketId: 4301 })
        .unwrap();
      const dryImg = (await host.readbackTicket(4301)).unwrap();
      const [dryR, , dryB] = meanRgb(dryImg.pixels);

      // Spawn WaterBodyInstance at y = 0 -> camera at y = -1.6 is underwater.
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: WaterBodyInstance, data: { body: oceanHandle } },
        )
        .unwrap();

      host
        .renderWorld(world, { width: 64, height: 64, elapsedSeconds: 1.0, readbackTicketId: 4302 })
        .unwrap();
      const wetImg = (await host.readbackTicket(4302)).unwrap();
      const [wetR, , wetB] = meanRgb(wetImg.pixels);

      expect(host.getSubsystemsStatus().waterAdvancedActive).toBe(true);
      // Underwater red absorption makes B/R ratio dramatically higher than warm dry sand baseline.
      expect(wetB / Math.max(wetR, 1)).toBeGreaterThan((dryB / Math.max(dryR, 1)) * 1.4);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('resolves an ocean and a raised lake in one scene, each at its own level', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const sandMat = assets
        .create(Materials.standard({ baseColor: [0.85, 0.78, 0.62, 1], roughness: 0.8 }))
        .unwrap();
      const ocean = assets.create(makeOceanAsset(0)).unwrap();
      // A 20 m lake whose surface is 10 m above the sea, 100 m east of the ocean's centre.
      const lake = assets
        .create({
          ...makeOceanAsset(10),
          type: 'lake',
          oceanExtentM: undefined,
          oceanCenterM: undefined,
          queryFootprint: [
            [-10, -10],
            [10, -10],
            [10, 10],
            [-10, 10],
          ],
        } as WaterBodyAsset)
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.3, -0.85, -0.4]),
            color: new Float32Array([1, 0.98, 0.92]),
            intensity: 2.5,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.7, 0.8, 0.95]), intensity: 0.9 },
        })
        .unwrap();
      for (const [x, y] of [
        [0, -3.2],
        [100, 6.8],
      ] as const) {
        world
          .spawn(
            {
              component: Transform,
              data: { pos: new Float32Array([x, y, 0]), scale: new Float32Array([30, 0.4, 30]) },
            },
            { component: MeshFilter, data: { assetHandle: box } },
            { component: MeshRenderer, data: { materials: [sandMat] } },
          )
          .unwrap();
      }
      let camera: EntityHandle | undefined;
      let ticket = 4350;
      // Each view looks slightly down the -Z axis from the given eye.
      const blueOverRed = async (eye: [number, number, number]) => {
        const target: [number, number, number] = [eye[0], eye[1] - 0.9, eye[2] - 5];
        // One camera entity per view, so no view inherits another's pose.
        if (camera !== undefined) world.despawn(camera).unwrap();
        camera = world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array(eye),
                quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]),
              },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
                clearColor: new Float32Array([0.6, 0.5, 0.4, 1]),
              },
            },
          )
          .unwrap();
        ticket++;
        host
          .renderWorld(world, {
            width: 64,
            height: 64,
            elapsedSeconds: 1,
            readbackTicketId: ticket,
          })
          .unwrap();
        const [r, , b] = meanRgb((await host.readbackTicket(ticket)).unwrap().pixels);
        return b / Math.max(r, 1);
      };
      const seaEye: [number, number, number] = [0, -1.6, 5];
      const lakeEye: [number, number, number] = [100, 8.4, 5];
      const drySea = await blueOverRed(seaEye);
      const dryLake = await blueOverRed(lakeEye);

      for (const [body, x] of [
        [ocean, 0],
        [lake, 100],
      ] as const) {
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([x, 0, 0]) } },
            { component: WaterBodyInstance, data: { body } },
          )
          .unwrap();
      }
      const wetSea = await blueOverRed(seaEye);
      const status = host.getSubsystemsStatus();
      expect(status.waterBodies).toBe(2);
      expect(status.waterBodiesDropped).toBe(0);
      // Overlap order puts the higher surface first.
      expect(status.waterLevel).toBeCloseTo(10, 4);
      expect(wetSea).toBeGreaterThan(drySea * 1.4);
      // 8.4 m is above the sea and below the lake surface: only the lake can submerge this eye.
      expect(await blueOverRed(lakeEye)).toBeGreaterThan(dryLake * 1.4);
      // The same height over the ocean is above its surface, outside the lake.
      const aboveSea = await blueOverRed([0, 8.4, 5]);
      expect(aboveSea).toBeLessThan(wetSea);
      // Between the bodies there is no water at any height.
      expect(await blueOverRed([60, -1.6, 5])).toBeLessThan(drySea * 1.2);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('renders VolumetricCloudLayer and PCSS contact shadows on Metal GPU', async () => {
    const kernel = await createDawnKernel();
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
            direction: new Float32Array([-0.3, -0.75, -0.5]),
            color: new Float32Array([1, 0.96, 0.88]),
            intensity: 3.5,
            castShadow: true,
            shadowFilter: DirectionalShadowFilterValue.pcssHigh,
            sourceAngle: 2.5,
          },
        })
        .unwrap();
      // Upward-looking camera into sky cloud shell.
      const eye: [number, number, number] = [0, 2, 0];
      const target: [number, number, number] = [0, 12, -10];
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 1000 }),
              clearColor: new Float32Array([0.02, 0.04, 0.08, 1]),
            },
          },
        )
        .unwrap();
      world
        .spawn({
          component: VolumetricCloudLayer,
          data: {
            enabled: true,
            bottomMeters: 800,
            thicknessMeters: 2500,
            extinctionOverridePerMeter: 0.0025,
            coverageBias: 0.45,
          },
        })
        .unwrap();

      host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 4303 }).unwrap();
      const img = (await host.readbackTicket(4303)).unwrap();
      const [r, g, b] = meanRgb(img.pixels);
      const st = host.getSubsystemsStatus();
      expect(st.volumetricCloudActive).toBe(true);
      expect(st.pcssActive).toBe(true);
      // Clouds visibly scatter bright sunlight over the dark clear color.
      expect(r + g + b).toBeGreaterThan(55);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('produces order-independent WBOIT output regardless of translucent plane spawn order', async () => {
    const runOrder = async (reverseOrder: boolean): Promise<readonly [number, number, number]> => {
      const kernel = await createDawnKernel();
      const host = KernelRenderHost.create(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const assets = new AssetRegistry();
      const world = new World({ assets });
      try {
        const plane = assets.create(createPlaneGeometry(2.5, 2.5).unwrap()).unwrap();
        const redMat = assets
          .create(Materials.standard({ baseColor: [0.95, 0.1, 0.1, 0.55], alphaMode: 'blend' }))
          .unwrap();
        const blueMat = assets
          .create(Materials.standard({ baseColor: [0.1, 0.25, 0.95, 0.55], alphaMode: 'blend' }))
          .unwrap();

        const specs = [
          { z: -2.2, mat: redMat },
          { z: -3.2, mat: blueMat },
        ];
        if (reverseOrder) specs.reverse();
        const faceCamQuat = quat.fromAxisAngle(quat.create(), [1, 0, 0], Math.PI * 0.5);
        for (const s of specs) {
          world
            .spawn(
              {
                component: Transform,
                data: { pos: new Float32Array([0, 0, s.z]), quat: faceCamQuat },
              },
              { component: MeshFilter, data: { assetHandle: plane } },
              { component: MeshRenderer, data: { materials: [s.mat] } },
            )
            .unwrap();
        }
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
                transparency: TRANSPARENCY_WEIGHTED_BLENDED,
                clearColor: new Float32Array([0.05, 0.05, 0.05, 1]),
              },
            },
          )
          .unwrap();

        host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 4304 }).unwrap();
        expect(host.getSubsystemsStatus().oitActive).toBe(true);
        const rb = (await host.readbackTicket(4304)).unwrap();
        const ci = (32 * 64 + 32) * 4;
        return [rb.pixels[ci] ?? 0, rb.pixels[ci + 1] ?? 0, rb.pixels[ci + 2] ?? 0];
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    const [rA, gA, bA] = await runOrder(false);
    const [rB, gB, bB] = await runOrder(true);
    // Both orders render blended red+blue and match within tight quantization tolerance.
    expect(rA + bA).toBeGreaterThan(80);
    expect(Math.abs(rA - rB)).toBeLessThanOrEqual(3);
    expect(Math.abs(gA - gB)).toBeLessThanOrEqual(3);
    expect(Math.abs(bA - bB)).toBeLessThanOrEqual(3);
  });

  it('renders Subsurface Scattering and StereoCamera side-by-side eyes on Metal GPU', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const box = assets.create(createBoxGeometry(1.4, 1.4, 1.4).unwrap()).unwrap();
      const sssMat = assets
        .create(
          Materials.standard({
            baseColor: [0.92, 0.58, 0.45, 1],
            roughness: 0.45,
            profileShapeMm: [2.4, 1.1, 0.5],
            scatterMask: 0.65,
          }),
        )
        .unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.3, -0.7, -0.6]),
            color: new Float32Array([1, 0.96, 0.92]),
            intensity: 2.8,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.4, 0.5, 0.65]), intensity: 0.6 },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [sssMat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 4.2]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
              clearColor: new Float32Array([0.02, 0.02, 0.03, 1]),
            },
          },
          {
            component: StereoCamera,
            data: {
              eyeSeparation: 0.12,
              convergence: 4.2,
              layout: StereoLayoutValue['side-by-side'],
              swapEyes: false,
            },
          },
        )
        .unwrap();

      host.renderWorld(world, { width: 128, height: 64, readbackTicketId: 4305 }).unwrap();
      const rb = (await host.readbackTicket(4305)).unwrap();
      const st = host.getSubsystemsStatus();
      expect(st.subsurfaceActive).toBe(true);
      expect(st.stereoActive).toBe(true);
      expect(st.stereoLayout).toBe(0);

      let leftLit = 0;
      let rightLit = 0;
      for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 128; x++) {
          const i = (y * 128 + x) * 4;
          const lum = (rb.pixels[i] ?? 0) + (rb.pixels[i + 1] ?? 0) + (rb.pixels[i + 2] ?? 0);
          if (lum > 40) {
            if (x < 64) leftLit += 1;
            else rightLit += 1;
          }
        }
      }
      // Both left and right stereo eye halves contain lit geometry.
      expect(leftLit).toBeGreaterThan(150);
      expect(rightLit).toBeGreaterThan(150);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it.each([
    false,
    true,
  ])('matches canonical McGuire-Bavoil oitComposite() without double-draw, excludes additive layers, and matches sorted fog (msaa=%s)', async (msaa) => {
    const size = 96;
    const camZ = 5;
    const tilt = (35 * Math.PI) / 180;
    const bgColor: [number, number, number] = [0.25, 0.25, 0.25];
    const occColor: [number, number, number] = [0.9, 0.9, 0.1];
    const straightOver: NonNullable<MaterialRenderState['blend']> = {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    };
    const layers = [
      { color: [1, 0, 0] as [number, number, number], alpha: 0.6, tilt },
      { color: [0, 1, 0] as [number, number, number], alpha: 0.5, tilt: -tilt },
      { color: [0, 0, 1] as [number, number, number], alpha: 0.4, tilt: 0 },
    ];
    const probes = [
      { name: 'left' as const, x: 20, y: 48 },
      { name: 'right' as const, x: 60, y: 44 },
      { name: 'background' as const, x: 30, y: 8 },
      { name: 'occluded' as const, x: 84, y: 48 },
    ];
    const srgbToLinear = (u8: number): number => {
      const s = u8 / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const readProbesLinear = (pixels: Uint8Array): Record<string, [number, number, number]> => {
      const out: Record<string, [number, number, number]> = {};
      for (const p of probes) {
        const i = (p.y * size + p.x) * 4;
        out[p.name] = [
          srgbToLinear(pixels[i] ?? 0),
          srgbToLinear(pixels[i + 1] ?? 0),
          srgbToLinear(pixels[i + 2] ?? 0),
        ];
      }
      return out;
    };
    const maxDelta = (
      a: Record<string, [number, number, number]>,
      b: Record<string, [number, number, number]>,
      names: readonly string[],
    ): number => {
      let d = 0;
      for (const n of names) {
        for (let c = 0; c < 3; c++) {
          d = Math.max(d, Math.abs((a[n]?.[c] ?? 0) - (b[n]?.[c] ?? 0)));
        }
      }
      return d;
    };

    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    let ticket = msaa ? 4500 : 4400;

    try {
      const quad = (w: number, h: number) =>
        assets.create(createPlaneGeometry(w, h).unwrap()).unwrap();
      const opaque = (c: [number, number, number]) =>
        assets.create(Materials.unlit([...c, 1], { renderState: { cullMode: 'none' } })).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, -3]) } },
          { component: MeshFilter, data: { assetHandle: quad(4, 4) } },
          { component: MeshRenderer, data: { materials: [opaque(bgColor)] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0.75, 0, 2]) } },
          { component: MeshFilter, data: { assetHandle: quad(0.4, 3) } },
          { component: MeshRenderer, data: { materials: [opaque(occColor)] } },
        )
        .unwrap();

      const layerMesh = quad(3, 1.2);
      const makeLayerMat = (
        color: [number, number, number],
        alpha: number,
        rs: MaterialRenderState = {},
      ) =>
        assets
          .create(
            Materials.unlit([...color, alpha], {
              renderState: { cullMode: 'none', blend: straightOver, ...rs },
            }),
          )
          .unwrap();

      let spawnedLayers: EntityHandle[] = [];
      const spawnLayers = (order: readonly number[]) => {
        for (const e of spawnedLayers) world.despawn(e).unwrap();
        spawnedLayers = order.map((idx) => {
          const l = layers[idx];
          if (l === undefined) throw new Error(`Missing OIT layer ${idx}`);
          return world
            .spawn(
              {
                component: Transform,
                data: {
                  pos: new Float32Array([0, 0, 0]),
                  quat: new Float32Array([0, Math.sin(l.tilt / 2), 0, Math.cos(l.tilt / 2)]),
                },
              },
              { component: MeshFilter, data: { assetHandle: layerMesh } },
              { component: MeshRenderer, data: { materials: [makeLayerMat(l.color, l.alpha)] } },
            )
            .unwrap();
        });
      };

      const camEntity = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, camZ]) } },
          {
            component: Camera,
            data: {
              projection: 1,
              left: -1,
              right: 1,
              bottom: -1,
              top: 1,
              near: 0.1,
              far: 10,
              aspect: 1,
              antialias: msaa ? 2 : 0,
              tonemap: 0,
              bloom: 0,
              clearColor: new Float32Array([0, 0, 0, 1]),
              transparency: TRANSPARENCY_WEIGHTED_BLENDED,
            },
          },
        )
        .unwrap();

      const renderAndRead = async () => {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        const id = ++ticket;
        host.renderWorld(world, { width: size, height: size, readbackTicketId: id }).unwrap();
        const rb = (await host.readbackTicket(id)).unwrap();
        return readProbesLinear(rb.pixels);
      };

      // 1. Canonical reference match (proves zero double-draw + exact McGuire-Bavoil eq.(9)).
      spawnLayers([0, 1, 2]);
      const fwd = await renderAndRead();
      const stOit = host.getSubsystemsStatus();
      expect(stOit.oitActive).toBe(true);
      expect(stOit.oitRequestedMode).toBe('weighted-blended');
      expect(stOit.oitAccumulatedDrawCount).toBe(3);
      expect(stOit.oitSortedDrawCount).toBe(0);
      expect(stOit.msaaSampleCount).toBe(msaa ? 4 : 1);

      for (const p of probes) {
        const xWorld = ((p.x + 0.5) / size) * 2 - 1;
        const expected =
          p.name === 'occluded'
            ? occColor
            : p.name === 'background'
              ? bgColor
              : oitComposite(
                  layers.map((l) => ({
                    color: l.color,
                    alpha: l.alpha,
                    viewDepth: camZ - -xWorld * Math.tan(l.tilt),
                  })),
                  bgColor,
                );
        for (let c = 0; c < 3; c++) {
          expect(
            Math.abs((fwd[p.name]?.[c] ?? 0) - (expected[c] ?? 0)),
            `msaa=${msaa} ${p.name}[${c}] live=${JSON.stringify(fwd[p.name])} ref=${JSON.stringify(expected)}`,
          ).toBeLessThanOrEqual(0.035);
        }
      }

      // 2. Order independence ([0,1,2] == [2,1,0]).
      spawnLayers([2, 1, 0]);
      const rev = await renderAndRead();
      expect(maxDelta(fwd, rev, ['left', 'right', 'background', 'occluded'])).toBeLessThanOrEqual(
        0.015,
      );

      // 3. Additive layer excluded from WBOIT -> stays in sorted pass and adds residual into bg.
      const additiveEntity = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 1]) } },
          { component: MeshFilter, data: { assetHandle: layerMesh } },
          {
            component: MeshRenderer,
            data: {
              materials: [
                makeLayerMat([0.25, 0, 0], 1, {
                  depthWriteEnabled: false,
                  blend: {
                    color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
                    alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
                  },
                }),
              ],
            },
          },
        )
        .unwrap();
      const mixed = await renderAndRead();
      const stMixed = host.getSubsystemsStatus();
      expect(stMixed.oitAccumulatedDrawCount).toBe(3);
      expect(stMixed.oitSortedDrawCount).toBe(1);
      const expectedResidual = 0.25 * (1 - 0.6) * (1 - 0.5) * (1 - 0.4);
      expect(
        Math.abs((mixed.left?.[0] ?? 0) - (rev.left?.[0] ?? 0) - expectedResidual),
      ).toBeLessThanOrEqual(0.015);
      world.despawn(additiveEntity).unwrap();

      // 4. Switching back to TRANSPARENCY_SORTED restores standard pass and is order-dependent.
      world.set(camEntity, Camera, { transparency: TRANSPARENCY_SORTED }).unwrap();
      spawnLayers([0, 1, 2]);
      const sortedA = await renderAndRead();
      const stSorted = host.getSubsystemsStatus();
      expect(stSorted.oitActive).toBe(false);
      expect(stSorted.oitRequestedMode).toBe('sorted');
      expect(stSorted.oitAccumulatedDrawCount).toBe(0);
      expect(stSorted.oitSortedDrawCount).toBe(3);
      spawnLayers([2, 1, 0]);
      const sortedB = await renderAndRead();
      expect(maxDelta(sortedA, sortedB, ['left', 'right'])).toBeGreaterThan(0.1);

      // 5. Fog parity: lone translucent blue layer under OIT matches sorted pass with Fog.
      world.set(camEntity, Camera, { transparency: TRANSPARENCY_WEIGHTED_BLENDED }).unwrap();
      spawnLayers([2]);
      const unfogged = await renderAndRead();
      world
        .spawn({
          component: Fog,
          data: {
            color: new Float32Array([1, 1, 1]),
            density: 0.15,
            heightFalloff: 0,
            maxOpacity: 1,
          },
        })
        .unwrap();
      const fogOit = await renderAndRead();
      world.set(camEntity, Camera, { transparency: TRANSPARENCY_SORTED }).unwrap();
      const fogSorted = await renderAndRead();
      expect(maxDelta(unfogged, fogOit, ['left', 'right'])).toBeGreaterThan(0.1);
      expect(maxDelta(fogOit, fogSorted, ['left', 'right'])).toBeLessThanOrEqual(0.02);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('masks stencil-testing outline interior via hardware depth24plus-stencil8 on KernelRenderHost', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const cubeMesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
      const cubeMat = assets
        .create({
          kind: 'material',
          passes: [
            {
              name: 'Forward',
              program: { module: 'forgeax::default-standard-pbr' },
              renderState: {
                stencilWriteMask: 0xff,
                stencil: { compare: 'always', passOp: 'replace' },
                tags: { LightMode: 'Forward' },
                queue: RenderQueue.Geometry as number,
                stencilReference: 1,
              },
            },
          ],
          values: { baseColor: [0.5, 0.5, 0.5, 1.0] },
        } as MaterialAsset)
        .unwrap();
      const outlineMat = assets
        .create({
          kind: 'material',
          passes: [
            {
              name: 'ForwardOutline',
              program: { module: 'forgeax::default-unlit' },
              renderState: {
                stencilReadMask: 0xff,
                stencil: { compare: 'not-equal' },
                depthWriteEnabled: false,
                tags: { LightMode: 'Forward' },
                queue: (RenderQueue.Geometry as number) + 1,
                stencilReference: 1,
              },
            },
          ],
          values: { baseColor: [0.04, 0.28, 0.26, 1.0] },
        } as MaterialAsset)
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: cubeMesh } },
          { component: MeshRenderer, data: { materials: [cubeMat] } },
        )
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([0, 0, 0]), scale: new Float32Array([1.12, 1.12, 1.12]) },
          },
          { component: MeshFilter, data: { assetHandle: cubeMesh } },
          { component: MeshRenderer, data: { materials: [outlineMat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 3]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 100 }),
              clearColor: new Float32Array([0.02, 0.02, 0.02, 1]),
            },
          },
        )
        .unwrap();

      host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 4601 }).unwrap();
      const rb = (await host.readbackTicket(4601)).unwrap();
      let outlinePixels = 0;
      let centerIsOutline = false;
      for (let y = 0; y < 128; y++) {
        for (let x = 0; x < 128; x++) {
          const off = (y * 128 + x) * 4;
          const r = (rb.pixels[off] ?? 0) / 255;
          const g = (rb.pixels[off + 1] ?? 0) / 255;
          const b = (rb.pixels[off + 2] ?? 0) / 255;
          if (g - r > 0.05 && b - r > 0.03) {
            outlinePixels += 1;
            if (x === 64 && y === 64) centerIsOutline = true;
          }
        }
      }
      expect(outlinePixels).toBeGreaterThanOrEqual(40);
      expect(centerIsOutline).toBe(false);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('renders EcsWaterSync Single-Layer Water Beer-Lambert bathymetry and cooked Gerstner WaveSet on Metal GPU', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const guidMap = new Map<string, unknown>();
    Object.defineProperty(assets, 'findByGuid', {
      value: (guid: string) => guidMap.get(guid),
      configurable: true,
    });
    const world = new World({ assets });

    try {
      const sandMat = assets
        .create(Materials.standard({ baseColor: [0.95, 0.82, 0.55, 1], roughness: 0.9 }))
        .unwrap();
      const cols = 16;
      const rows = 16;
      const heights = new Float32Array(cols * rows);
      const weights = new Float32Array(cols * rows).fill(1);
      for (let z = 0; z < rows; z++) {
        for (let x = 0; x < cols; x++) {
          const u = x / (cols - 1);
          // Left half shallow (-0.35 m), right half deep (-10 m)
          heights[z * cols + x] = u < 0.5 ? -0.35 : -10.0;
        }
      }
      const terrainHandle = assets
        .create({
          kind: 'terrain',
          columns: cols,
          rows,
          spacing: 1.6,
          subsectionVertices: cols,
          heights,
          weights,
          layers: [{ material: Number(sandMat) as never, blend: 'weight' as const }],
        } as never)
        .unwrap();

      const slwGuid = '01900000-0000-7000-8000-00000000b101';
      const waveGuid = '01900000-0000-7000-8000-00000000b102';
      const slwMatHandle = assets
        .create({
          kind: 'material',
          passes: [{ name: 'color', program: { module: 'forgeax::single-layer-water' } }],
          parameters: [
            { name: 'absorptionPerM', type: 'vec3' },
            { name: 'scatteringPerM', type: 'vec3' },
            { name: 'roughness', type: 'f32' },
            { name: 'foamAmount', type: 'f32' },
            { name: 'surfaceCrestFoamAmount', type: 'f32' },
          ],
          values: {
            absorptionPerM: [0.95, 0.14, 0.03],
            scatteringPerM: [0.02, 0.06, 0.09],
            roughness: 0.04,
            foamAmount: 0.3,
            surfaceCrestFoamAmount: 0.4,
          },
        } as unknown as MaterialAsset)
        .unwrap();
      const cookedWaveSet = cookWaterAsset(
        {
          kind: 'water-wave-set',
          waveSource: {
            kind: 'generated',
            seed: 42,
            generatorId: 'custom-gerstner-test',
            generatorVersion: '1',
            generatorConfig: {},
          },
          depthMaskM: 2.0,
          maxWaveHeightM: 0.5,
          timeSource: 'fixed-step',
        },
        {
          generateWaves: () =>
            ok([
              { directionXZ: [1, 0], wavelengthM: 6, amplitudeM: 0.14, steepness: 0.25 },
              {
                directionXZ: [0.7, 0.71414284],
                wavelengthM: 3.5,
                amplitudeM: 0.08,
                steepness: 0.2,
              },
            ]),
        },
      ).unwrap();
      const waveHandle = assets.create(cookedWaveSet).unwrap();
      guidMap.set(slwGuid, slwMatHandle);
      guidMap.set(waveGuid, waveHandle);

      const oceanAsset: WaterBodyAsset = {
        ...makeOceanAsset(0),
        surfaceMaterialGuid: slwGuid,
        waveSetGuid: waveGuid,
        oceanExtentM: [24, 24],
      };
      const oceanHandle = assets.create(oceanAsset).unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0.1, -0.95, -0.2]),
            color: new Float32Array([1, 0.98, 0.92]),
            intensity: 3.0,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.55, 0.72, 0.95]), intensity: 0.7 },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([-11.5, 0, -11.5]) } },
          { component: Terrain, data: { asset: terrainHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: WaterBodyInstance, data: { body: oceanHandle } },
        )
        .unwrap();

      const eye: [number, number, number] = [0, 9.5, 0.2];
      const target: [number, number, number] = [0, 0, 0];
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, target, [0, 0, -1]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 120 }),
              clearColor: new Float32Array([0.2, 0.3, 0.45, 1]),
            },
          },
        )
        .unwrap();

      host
        .renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.2, readbackTicketId: 4701 })
        .unwrap();
      const f0 = (await host.readbackTicket(4701)).unwrap();
      host
        .renderWorld(world, { width: 64, height: 64, elapsedSeconds: 1.9, readbackTicketId: 4702 })
        .unwrap();
      const f1 = (await host.readbackTicket(4702)).unwrap();

      let shallowR = 0;
      let shallowB = 0;
      let deepR = 0;
      let deepB = 0;
      for (let y = 20; y < 44; y++) {
        for (let x = 8; x < 24; x++) {
          const o = (y * 64 + x) * 4;
          shallowR += f0.pixels[o] ?? 0;
          shallowB += f0.pixels[o + 2] ?? 0;
        }
        for (let x = 40; x < 56; x++) {
          const o = (y * 64 + x) * 4;
          deepR += f0.pixels[o] ?? 0;
          deepB += f0.pixels[o + 2] ?? 0;
        }
      }
      // Shallow seabed transmits warm red/yellow sand; deep ocean absorbs red strongly via Beer-Lambert.
      expect(shallowR / Math.max(shallowB, 1)).toBeGreaterThan((deepR / Math.max(deepB, 1)) * 1.35);

      let diffSum = 0;
      for (let i = 0; i < f0.pixels.length; i += 4) {
        diffSum +=
          Math.abs((f0.pixels[i] ?? 0) - (f1.pixels[i] ?? 0)) +
          Math.abs((f0.pixels[i + 1] ?? 0) - (f1.pixels[i + 1] ?? 0)) +
          Math.abs((f0.pixels[i + 2] ?? 0) - (f1.pixels[i + 2] ?? 0));
      }
      expect(diffSum).toBeGreaterThan(200);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('renders zero-parameter single-layer-medium surface with scene backdrop transmission on Metal GPU', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const mediumWgsl = `#define_import_path game::water_surface_a
#import forgeax_material::single_layer_medium_surface_v1::{SingleLayerMediumSurfaceInput, SingleLayerMediumSurfaceData}
fn evaluate_surface(input : SingleLayerMediumSurfaceInput) -> SingleLayerMediumSurfaceData {
  let _ev = read_waterEvents(input.eventRangeStart);
  let ripple = 0.08 * sin(input.positionWS.x * 2.5 + input.frameTime * 3.0 + _ev.time);
  let n = normalize(vec3<f32>(ripple, 1.0, 0.0));
  return SingleLayerMediumSurfaceData(n, 0.06, 1.0, 0.0, vec3<f32>(0.55, 0.08, 0.02), vec3<f32>(0.02, 0.05, 0.08), 1.333, 0.2, 60.0);
}`;
    Object.defineProperty(assets, 'shaderRegistry', {
      value: {
        materialParamSchemaProjection: () => undefined,
        shaderTemplateSources: () => ({ 'game::water_surface_a': mediumWgsl }),
      },
      configurable: true,
    });
    const world = new World({ assets });

    try {
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const sandMat = assets
        .create(Materials.standard({ baseColor: [0.95, 0.8, 0.55, 1], roughness: 0.85 }))
        .unwrap();
      const mediumMat = assets
        .create(SINGLE_LAYER_MEDIUM_SURFACE_EXAMPLE as unknown as MaterialAsset)
        .unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.2, -0.95, -0.2]),
            color: new Float32Array([1, 0.98, 0.94]),
            intensity: 2.8,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.6, 0.75, 0.95]), intensity: 0.6 },
        })
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([0, -2.0, 0]), scale: new Float32Array([20, 0.2, 20]) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [sandMat] } },
        )
        .unwrap();

      const eye: [number, number, number] = [0, 5.0, 0.5];
      const target: [number, number, number] = [0, 0, 0];
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, target, [0, 0, -1]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 80 }),
              clearColor: new Float32Array([0.2, 0.25, 0.35, 1]),
            },
          },
        )
        .unwrap();

      host
        .renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.1, readbackTicketId: 4801 })
        .unwrap();
      const dry = (await host.readbackTicket(4801)).unwrap();
      const [dryR, , dryB] = meanRgb(dry.pixels);

      world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([0, 0, 0]), scale: new Float32Array([20, 0.02, 20]) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [mediumMat] } },
        )
        .unwrap();

      host
        .renderWorld(world, { width: 64, height: 64, elapsedSeconds: 0.3, readbackTicketId: 4802 })
        .unwrap();
      const med = (await host.readbackTicket(4802)).unwrap();
      const [medR, , medB] = meanRgb(med.pixels);

      expect(medB / Math.max(medR, 1)).toBeGreaterThan((dryB / Math.max(dryR, 1)) * 1.4);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
