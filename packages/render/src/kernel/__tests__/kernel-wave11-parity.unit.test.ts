// Wave 11 parity tests on real NativeRenderKernel (Metal/Vulkan/DX12):
//   1. EcsTerrainSync heightfield rendering + submitted terrain section height query
//   2. EcsWaterSync animated 4-BGL water surface rendering (ocean + river) and despawn cleanup
//   3. Fullscreen depth-reading RenderFeature Reverse-Z contract + non-filtering depth sampler

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { Transform, WaterBodyInstance } from '@forgeax/engine-scene';
import { Terrain, terrainSurfaceHeight } from '@forgeax/engine-terrain';
import { ok, type WaterBodyAsset } from '@forgeax/engine-types';
import { kernelWater } from '@forgeax/engine-water/render';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Skylight } from '../../components/skylight';
import { createFullscreenRenderFeature } from '../../features/fullscreen';
import { samplerContribution } from '../../index';
import { Materials } from '../../materials';
import { createTerrainReceiptOwner, querySubmittedTerrainHeight } from '../../terrain/submitted';
import { collectSubmittedTerrainSections } from '../ecs-terrain-sync';
import { createKernelRenderHost } from '../kernel-render-host';

const describeNative = isNativeRenderKernelAvailable() ? describe : describe.skip;

function makeTestTerrainSource(materialHandle: number) {
  const res = 16;
  const heights = new Float32Array(res * res);
  const weights = new Float32Array(res * res);
  for (let z = 0; z < res; z++) {
    for (let x = 0; x < res; x++) {
      const u = x / (res - 1);
      const v = z / (res - 1);
      heights[z * res + x] = 0.5 + 0.3 * Math.sin(u * Math.PI) * Math.cos((v - 0.5) * Math.PI);
      weights[z * res + x] = 1;
    }
  }
  return {
    kind: 'terrain' as const,
    columns: res,
    rows: res,
    spacing: 1,
    subsectionVertices: res,
    heights,
    weights,
    layers: [{ material: materialHandle as never, blend: 'weight' as const }],
  };
}

function makeTestOceanBodyAsset(): WaterBodyAsset {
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
      points: [mkPt(0, -16, -16), mkPt(1, 16, -16), mkPt(2, 16, 16), mkPt(3, -16, 16)],
      interpolationVersion: 'water-spline/2',
    },
    baseHeightM: 0,
    overlapPriority: 0,
    maxWaveHeightM: 0.5,
    surfaceMaterialGuid: '00000000-0000-0000-0000-000000000001',
    flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
    collision: { type: 'none', enabled: false },
    queryFootprint: [
      [-16, -16],
      [16, -16],
      [16, 16],
      [-16, 16],
    ],
    oceanExtentM: [32, 32],
    oceanCenterM: [0, 0],
  };
}

function countNonClearPixels(
  pixels: Uint8Array,
  clearR: number,
  clearG: number,
  clearB: number,
): number {
  let count = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const dr = Math.abs((pixels[i] ?? 0) - clearR);
    const dg = Math.abs((pixels[i + 1] ?? 0) - clearG);
    const db = Math.abs((pixels[i + 2] ?? 0) - clearB);
    if (dr + dg + db > 12) count += 1;
  }
  return count;
}

describeNative('Wave 11 parity on NativeRenderKernel (Metal GPU)', () => {
  it('renders ECS Terrain heightfields and answers querySubmittedTerrainHeight accurately', async () => {
    const kernel = createNativeRenderKernel({ width: 96, height: 96, headless: true }).unwrap();
    const host = createKernelRenderHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });

    try {
      const grassMat = assets
        .create(Materials.standard({ baseColor: [0.35, 0.55, 0.25, 1] }))
        .unwrap();
      const terrainHandle = assets
        .create(makeTestTerrainSource(Number(grassMat)) as never)
        .unwrap();
      const terrainEntity = world
        .spawn(
          { component: Transform, data: { pos: [-8, 0, -8] } },
          { component: Terrain, data: { asset: terrainHandle } },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: { direction: [-0.4, -0.9, -0.3], color: [1, 1, 1], intensity: 2.5 },
        })
        .unwrap();
      world
        .spawn({ component: Skylight, data: { color: [0.6, 0.7, 0.85], intensity: 0.8 } })
        .unwrap();
      const eye: [number, number, number] = [0, 6, 10];
      const target: [number, number, number] = [0, 0.5, 0];
      world
        .spawn(
          {
            component: Transform,
            data: { pos: eye, quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]) },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
              clearColor: [0.02, 0.02, 0.05, 1],
            },
          },
        )
        .unwrap();

      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 1101 }).unwrap();
      const rb = (await host.readbackTicket(1101)).unwrap();
      expect(countNonClearPixels(rb.pixels, 5, 5, 13)).toBeGreaterThan(2000);

      const sections = collectSubmittedTerrainSections(world);
      expect(sections.length).toBe(1);
      const owner = createTerrainReceiptOwner(() => true);
      const receipt = {
        frameId: 1,
        deviceGeneration: 1,
        presentation: 'ready',
        completed: Promise.resolve(ok(undefined)),
      } as never;
      owner.register(receipt, [{ view: 'main', sections }]);
      const queried = (
        await querySubmittedTerrainHeight(receipt, {
          entity: Number(terrainEntity),
          view: 'main',
          x: 0,
          z: 0,
        })
      ).unwrap();
      expect(queried).toBeDefined();
      const firstSection = sections[0];
      expect(firstSection).toBeDefined();
      if (firstSection !== undefined) {
        const expected = terrainSurfaceHeight(
          firstSection.surface,
          0,
          0,
          firstSection.sectionOrigin,
          firstSection.translation,
        );
        expect(Math.abs((queried ?? 0) - (expected ?? 0))).toBeLessThan(1e-5);
      }
      owner.clear();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('renders animated ECS WaterBodyInstance surfaces and removes them cleanly on despawn', async () => {
    const kernel = createNativeRenderKernel({ width: 96, height: 96, headless: true }).unwrap();
    const host = createKernelRenderHost(kernel, {
      water: kernelWater,
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const bodyHandle = assets.create(makeTestOceanBodyAsset()).unwrap();
      const waterEntity = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: { direction: [-0.3, -0.85, -0.45], color: [1, 0.96, 0.9], intensity: 2.8 },
        })
        .unwrap();
      world
        .spawn({ component: Skylight, data: { color: [0.55, 0.72, 0.95], intensity: 1.0 } })
        .unwrap();
      const eye: [number, number, number] = [0, 5, 10];
      const target: [number, number, number] = [0, 0, 0];
      world
        .spawn(
          {
            component: Transform,
            data: { pos: eye, quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]) },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
              clearColor: [0.02, 0.02, 0.04, 1],
            },
          },
        )
        .unwrap();

      host
        .renderWorld(world, { width: 96, height: 96, elapsedSeconds: 0.25, readbackTicketId: 1102 })
        .unwrap();
      const rb0 = (await host.readbackTicket(1102)).unwrap();
      expect(countNonClearPixels(rb0.pixels, 5, 5, 10)).toBeGreaterThan(2500);

      host
        .renderWorld(world, { width: 96, height: 96, elapsedSeconds: 1.75, readbackTicketId: 1103 })
        .unwrap();
      const rb1 = (await host.readbackTicket(1103)).unwrap();
      let waveDiffPixels = 0;
      for (let i = 0; i < rb0.pixels.length; i += 4) {
        if (
          Math.abs((rb0.pixels[i] ?? 0) - (rb1.pixels[i] ?? 0)) +
            Math.abs((rb0.pixels[i + 1] ?? 0) - (rb1.pixels[i + 1] ?? 0)) +
            Math.abs((rb0.pixels[i + 2] ?? 0) - (rb1.pixels[i + 2] ?? 0)) >
          4
        ) {
          waveDiffPixels += 1;
        }
      }
      expect(waveDiffPixels).toBeGreaterThan(500);

      world.despawn(waterEntity).unwrap();
      host
        .renderWorld(world, { width: 96, height: 96, elapsedSeconds: 2.0, readbackTicketId: 1104 })
        .unwrap();
      const rbCleared = (await host.readbackTicket(1104)).unwrap();
      const clearR = rbCleared.pixels[0] ?? 0;
      const clearG = rbCleared.pixels[1] ?? 0;
      const clearB = rbCleared.pixels[2] ?? 0;
      expect(countNonClearPixels(rbCleared.pixels, clearR, clearG, clearB)).toBe(0);
      expect(countNonClearPixels(rb0.pixels, clearR, clearG, clearB)).toBeGreaterThan(2500);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('exposes Reverse-Z depth contract with non-filtering sampler to fullscreen RenderFeatures', async () => {
    const kernel = createNativeRenderKernel({ width: 64, height: 64, headless: true }).unwrap();
    const host = createKernelRenderHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    const depthProbeWgsl = /* wgsl */ `
struct FullscreenOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> FullscreenOutput {
  var x = -1.0; var y = -1.0;
  if (i == 1u) { x = 3.0; }
  if (i == 2u) { y = 3.0; }
  var out: FullscreenOutput;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>((x + 1.0) * 0.5, 1.0 - (y + 1.0) * 0.5);
  return out;
}
@group(1) @binding(0) var sceneTexture: texture_2d<f32>;
@group(1) @binding(1) var sceneSampler: sampler;
@group(1) @binding(2) var depthTex: texture_depth_2d;
@group(1) @binding(3) var depthSampler: sampler;
@fragment
fn fs_main(in: FullscreenOutput) -> @location(0) vec4<f32> {
  let _unused = textureSample(sceneTexture, sceneSampler, in.uv);
  let revZ = textureSample(depthTex, depthSampler, in.uv);
  return vec4<f32>(clamp(revZ * 12.0, 0.0, 1.0), 0.0, 0.0, 1.0);
}
`;

    try {
      const feature = createFullscreenRenderFeature({
        identity: 'wave11::reverse-z-depth-probe',
        source: depthProbeWgsl,
        reads: [{ key: 'sceneColor' }, { key: 'depth', sampleType: 'depth' }],
      });
      host.installRenderFeature(feature).unwrap();

      const cubeMesh = assets.create(createBoxGeometry(1.4, 1.4, 1.4).unwrap()).unwrap();
      const mat = assets.create(Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1] })).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, -2.5] } },
          { component: MeshFilter, data: { assetHandle: cubeMesh } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
              clearColor: [0, 0, 0, 1],
            },
          },
        )
        .unwrap();

      host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 1105 }).unwrap();
      const rb = (await host.readbackTicket(1105)).unwrap();
      const centerIdx = (32 * 64 + 32) * 4;
      const cornerIdx = (2 * 64 + 2) * 4;
      const centerR = rb.pixels[centerIdx] ?? 0;
      const cornerR = rb.pixels[cornerIdx] ?? 0;
      // Near cube has Reverse-Z > 0 (~0.04 -> *12 = ~0.48 -> > 60), sky/far clear has Reverse-Z == 0.
      expect(centerR).toBeGreaterThan(40);
      expect(cornerR).toBeLessThan(5);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
