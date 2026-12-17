// End-to-end Dawn GPU verification for the three restored & render-kernel-adapted subsystems:
//   A. Volumetric cloud ground shadow map (`castCloudShadows` + `shadowMode: 1`), 3D-texture
//      `CloudMaterialAsset` LUT binding, and quarter-res Mode-0 temporal reconstruction.
//   B. GPU terrain layer baking with >4 layers (6 layers across multi-section terrain + weightDetail).
//   C. `EcsGpuTextureSync` compute-volume pass + 3D mip generation (`mips: { kind: 'generate' }`).

import {
  AssetRegistry,
  gpuTextureContribution,
  textureGeneratorContribution,
} from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import {
  type AssetHandle,
  type GpuTextureAsset,
  type MaterialAsset,
  ok,
  standardSurfaceParameters,
  type TerrainAsset,
  type TextureAsset,
  type TextureGeneratorAsset,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { cloudMaterialKind } from '../../cloud/authoring/assets';
import type { CloudMaterialAsset } from '../../cloud/contracts';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Skylight } from '../../components/skylight';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import { samplerContribution } from '../../index';
import { Materials } from '../../materials';
import { EcsGpuTextureSync } from '../ecs-gpu-texture-sync';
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

function solidMaterial(
  assets: AssetRegistry,
  baseColor: readonly [number, number, number, number],
  emissive: readonly [number, number, number] = [0, 0, 0],
) {
  const asset: MaterialAsset = {
    kind: 'material',
    parameters: standardSurfaceParameters([]),
    values: {
      baseColor: [...baseColor],
      emissive: [...emissive],
      emissiveIntensity: 1,
      metallic: 0,
      roughness: 0.9,
    },
    passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
  };
  return assets.create(asset).unwrap();
}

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

describe('Restored Cloud Shadow/3D LUT/Reconstruction, >4-Layer Terrain Bake, & Compute/3D-Mip TexGen [dawn]', () => {
  it('casts real Beer shadow map ground shadows from a 3D-texture CloudMaterialAsset with quarter-res temporal reconstruction', async () => {
    const { kernel, uncapturedErrors } = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, { width: 96, height: 96 }).unwrap();
    try {
      const assets = new AssetRegistry();
      assets.installDecoder(cloudMaterialKind, {
        decode: async ({ envelope }) => ok(envelope.payload as CloudMaterialAsset),
        prepare: (value) => ok(value),
      });
      const world = new World({ assets });
      world.components.register(Transform).unwrap();
      world.components.register(Camera).unwrap();
      world.components.register(DirectionalLight).unwrap();
      world.components.register(Skylight).unwrap();
      world.components.register(MeshFilter).unwrap();
      world.components.register(MeshRenderer).unwrap();
      world.components.register(VolumetricCloudLayer).unwrap();

      // 3D LUT texture filled with uniform high density (255) across all 4x4x4 voxels.
      const lutBytes = new Uint8Array(4 * 4 * 4 * 4).fill(255);
      const lutAsset: TextureAsset = {
        kind: 'texture',
        shape: { viewDimension: '3d', extent: { width: 4, height: 4, depth: 4 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: lutBytes,
      };
      const lutHandle = assets.create(lutAsset).unwrap();

      const customCloudSource = /* wgsl */ `
@group(0) @binding(1) var cloudSampler: sampler;
@group(0) @binding(2) var densityLut: texture_3d<f32>;
fn evaluateCloudMedium(ctx: CloudMediumContext, params: CloudParameters) -> CloudMediumSample {
  let uvw = fract(ctx.positionMeters * 0.0002);
  let lut = textureSampleLevel(densityLut, cloudSampler, uvw, 0.0).r;
  let ext = clamp(lut * params.densityScale, 0.0, 1.0) * 0.02;
  return CloudMediumSample(ext, vec3f(0.95, 0.95, 0.98), vec3f(0.0), 1.0);
}
`;
      const cloudMat: CloudMaterialAsset = {
        kind: 'cloud-material',
        version: 2,
        model: 'program',
        parameters: {
          densityScale: { kind: 'scalar', default: 1.0 },
          densityLut: {
            kind: 'texture',
            dimension: '3d',
            default: lutHandle as unknown as string,
          },
        },
        variants: [
          {
            staticValues: {},
            programIdentity: 'default',
            artifact: customCloudSource,
            compilerIdentity: 'test',
            programDigest: 'par-gap-cloud-3d-lut-shadow',
            bindings: [],
          },
        ],
        rendererPrograms: {
          default: customCloudSource,
        },
        cookIdentity: 'par-gap-cloud-3d-lut-shadow',
      };
      const cloudMatHandle = assets.create(cloudMaterialKind, cloudMat).unwrap();

      const planeMesh = assets.create(createPlaneGeometry(40, 40).unwrap()).unwrap();
      const groundMat = assets
        .create(
          Materials.standard({
            baseColor: [0.9, 0.9, 0.9, 1],
            roughness: 0.95,
            metallic: 0,
            renderState: { cullMode: 'none' },
          }),
        )
        .unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0, -1, 0]),
            color: new Float32Array([1, 1, 1]),
            intensity: 3.5,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.1, 0.1, 0.12]), intensity: 0.15 },
        })
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 0]),
              quat: new Float32Array([-Math.SQRT1_2, 0, 0, Math.SQRT1_2]),
            },
          },
          { component: MeshFilter, data: { assetHandle: planeMesh } },
          { component: MeshRenderer, data: { materials: [groundMat] } },
        )
        .unwrap();
      // Camera looking down at the ground plane so the cloud layer overhead casts shadows onto it.
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 12, 0]),
              quat: new Float32Array([-Math.SQRT1_2, 0, 0, Math.SQRT1_2]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.5, far: 200 }),
              tonemap: 0,
              antialias: 0,
              bloom: 0,
            },
          },
        )
        .unwrap();
      const cloudEnt = world
        .spawn({
          component: VolumetricCloudLayer,
          data: {
            material: cloudMatHandle as AssetHandle<'cloud-material'>,
            enabled: true,
            bottomMeters: 500,
            thicknessMeters: 800,
            shadowMode: 1,
            castCloudShadows: false,
            surfaceShadowStrength: 1.0,
            shadowExtentMeters: 8000,
            shadowResolution: 64,
            shadowMapSamples: 16,
            shadowMapUe5Reference: true,
          },
        })
        .unwrap();

      propagateTransforms(world);
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 6101 }).unwrap();
      const unshadowed = (await host.readbackTicket(6101)).unwrap();
      const litAvg = avgRgb(unshadowed.pixels, 96, 32, 32, 64, 64);

      // Enable Beer shadow map + ground shadow casting and render 2 frames to verify temporal history.
      world.set(cloudEnt, VolumetricCloudLayer, { castCloudShadows: true }).unwrap();
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 6102 }).unwrap();
      await host.readbackTicket(6102);
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 6103 }).unwrap();
      const shadowed = (await host.readbackTicket(6103)).unwrap();
      const darkAvg = avgRgb(shadowed.pixels, 96, 32, 32, 64, 64);

      expect(uncapturedErrors).toEqual([]);
      const status = host.getSubsystemsStatus();
      expect(status.cloudMode0?.acceptedFrame).toBeGreaterThanOrEqual(2);
      expect(status.cloudMode0?.historyValid).toBe(true);
      // Ground plane must be lit when castCloudShadows=false and substantially darkened when true.
      expect(litAvg[0]).toBeGreaterThan(100);
      expect(darkAvg[0]).toBeLessThan(litAvg[0] * 0.65);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('bakes >4 terrain layers (layers 4 & 5) via GPU 2d-array baking with weightDetail on multi-section terrain', async () => {
    const { kernel, uncapturedErrors } = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, { width: 96, height: 96 }).unwrap();
    try {
      const assets = new AssetRegistry();
      assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
      const world = new World({ assets });
      world.components.register(Transform).unwrap();
      world.components.register(Camera).unwrap();
      world.components.register(Terrain).unwrap();

      // 6 distinct emissive layers so we directly read back exact baked layer colors without shadow variance:
      // layers 0..3: dim red/gray; layer 4: bright green; layer 5: bright blue.
      const mat0 = solidMaterial(assets, [0.2, 0.02, 0.02, 1], [0.2, 0.02, 0.02]);
      const mat1 = solidMaterial(assets, [0.2, 0.05, 0.02, 1], [0.2, 0.05, 0.02]);
      const mat2 = solidMaterial(assets, [0.2, 0.08, 0.02, 1], [0.2, 0.08, 0.02]);
      const mat3 = solidMaterial(assets, [0.2, 0.1, 0.02, 1], [0.2, 0.1, 0.02]);
      const mat4 = solidMaterial(assets, [0.02, 0.95, 0.02, 1], [0.02, 0.95, 0.02]);
      const mat5 = solidMaterial(assets, [0.02, 0.02, 0.95, 1], [0.02, 0.02, 0.95]);

      const detailTex: TextureAsset = {
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 4, height: 4 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array(4 * 4 * 4).fill(128),
      };
      assets.create(detailTex).unwrap();

      // 3 columns x 2 rows = 2 sections side-by-side (subsectionVertices = 2, spacing = 2):
      // section 0: x=0..2 (uses activeLayers [0, 1, 2, 3])
      // section 1: x=2..4 (uses activeLayers [4, 5], strictly > 4 layers!)
      const cols = 3;
      const rows = 2;
      const layerCount = 6;
      const weights = new Float32Array(cols * rows * layerCount);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const base = (r * cols + c) * layerCount;
          if (c === 0) {
            weights[base + 0] = 1;
          } else {
            // Section 1 vertices: pure layer 4 on row 0, pure layer 5 on row 1.
            weights[base + 4] = r === 0 ? 1 : 0;
            weights[base + 5] = r === 1 ? 1 : 0;
          }
        }
      }

      const terrainAsset: TerrainAsset = {
        kind: 'terrain',
        columns: cols,
        rows,
        subsectionVertices: 2,
        spacing: 2,
        heights: new Float32Array(cols * rows),
        weights,
        layers: [
          { material: mat0, blend: 'weight' },
          { material: mat1, blend: 'weight' },
          { material: mat2, blend: 'weight' },
          { material: mat3, blend: 'weight' },
          { material: mat4, blend: 'weight' },
          { material: mat5, blend: 'weight' },
        ],
        sections: [
          { x: 0, z: 0, activeLayers: [0, 1, 2, 3] },
          { x: 2, z: 0, activeLayers: [4, 5] },
        ],
        materialEncoding: { kind: 'weights' },
      };
      const terrainHandle = assets.create(terrainAsset).unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([-2, 0, -1]) } },
          { component: Terrain, data: { asset: terrainHandle, forcedLod: 0 } },
        )
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 2.2, 0]),
              quat: new Float32Array([-Math.SQRT1_2, 0, 0, Math.SQRT1_2]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: 1.0, aspect: 1, near: 0.1, far: 20 }),
              tonemap: 0,
              antialias: 0,
              bloom: 0,
            },
          },
        )
        .unwrap();

      propagateTransforms(world);
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 6201 }).unwrap();
      const rb = (await host.readbackTicket(6201)).unwrap();

      expect(uncapturedErrors).toEqual([]);
      // Right half (section 1) has top-right (layer 4 -> green) and bottom-right (layer 5 -> blue).
      const topRight = avgRgb(rb.pixels, 96, 60, 14, 76, 24);
      const botRight = avgRgb(rb.pixels, 96, 60, 72, 76, 82);
      const ctx = JSON.stringify({ topRight, botRight });
      expect(topRight[1], ctx).toBeGreaterThan(140);
      expect(topRight[1], ctx).toBeGreaterThan(topRight[0] * 2);
      expect(botRight[2], ctx).toBeGreaterThan(140);
      expect(botRight[2], ctx).toBeGreaterThan(botRight[0] * 2);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('executes compute-volume pass and 3D mip generation in EcsGpuTextureSync on real GPU', async () => {
    const { kernel, uncapturedErrors } = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, { width: 64, height: 64 }).unwrap();
    try {
      const assets = new AssetRegistry();
      assets.installDecoder(
        textureGeneratorContribution.kind,
        textureGeneratorContribution.decoder,
      );
      assets.installDecoder(gpuTextureContribution.kind, gpuTextureContribution.decoder);
      const world = new World({ assets });
      world.components.register(Transform).unwrap();
      world.components.register(Camera).unwrap();

      const genGuid = '22222222-2222-4222-8222-222222222222';
      const outGuid = '33333333-3333-4333-8333-333333333333';

      const generatorAsset: TextureGeneratorAsset = {
        kind: 'texture-generator',
        parameters: [],
        values: {},
        inputs: {},
        transient: {},
        outputs: {
          volume: {
            shape: { viewDimension: '3d', extent: { width: 4, height: 4, depth: 4 } },
            format: 'rgba8unorm',
            colorSpace: 'linear',
            mips: { kind: 'generate' },
          },
        },
        passes: [
          {
            name: 'fill-volume',
            kind: 'compute-volume',
            program: { module: 'test::compute_vol_mip' },
            reads: [],
            writes: ['volume'],
          },
        ],
        programs: {
          schemaVersion: 1,
          entries: [
            {
              identifier: 'test::compute_vol_mip',
              hash: 'compute-vol-mip-v1',
              wgsl: `
@group(0) @binding(0) var<storage, read_write> generatorVolume: array<u32>;
@group(0) @binding(1) var<uniform> generatorExtent: vec4<u32>;

fn volumeValue(coord: vec3<u32>, extent: vec3<u32>) -> f32 {
  return f32(coord.x + coord.y + coord.z + 1u) / f32(extent.x + extent.y + extent.z);
}

@compute @workgroup_size(4, 4, 4)
fn cs_generator_volume(@builtin(global_invocation_id) gid: vec3<u32>) {
  let extent = generatorExtent.xyz;
  let wordsPerRow = generatorExtent.w;
  if (gid.x >= wordsPerRow || gid.y >= extent.y || gid.z >= extent.z) { return; }
  var word = 0u;
  for (var lane = 0u; lane < 4u; lane = lane + 1u) {
    let x = gid.x * 4u + lane;
    if (x < extent.x) {
      let v = clamp(volumeValue(vec3<u32>(x, gid.y, gid.z), extent), 0.0, 1.0);
      word = word | (u32(round(v * 255.0)) << (lane * 8u));
    }
  }
  generatorVolume[(gid.z * extent.y + gid.y) * wordsPerRow + gid.x] = word;
}
`,
            },
          ],
        },
      };

      const gpuTexAsset: GpuTextureAsset = {
        kind: 'gpu-texture',
        shape: { viewDimension: '3d', extent: { width: 4, height: 4, depth: 4 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'generate' },
        source: { kind: 'generated', generator: genGuid, output: 'volume' },
      };

      // Lightweight registry facade matching EcsGpuTextureSync's AssetRegistryLike contract.
      const fakeGenHandle = 101 as unknown as AssetHandle;
      const fakeTexHandle = 102 as unknown as AssetHandle;
      const registryFacade = {
        findByGuid(guid: string) {
          if (guid === genGuid) return fakeGenHandle;
          if (guid === outGuid) return fakeTexHandle;
          return undefined;
        },
        revision() {
          return ok(1);
        },
        snapshot(_handle: AssetHandle) {
          return ok({
            read<T>(h: number) {
              if (h === Number(fakeGenHandle)) return ok(generatorAsset as unknown as T);
              if (h === Number(fakeTexHandle)) return ok(gpuTexAsset as unknown as T);
              return { ok: false as const };
            },
            dispose() {},
          });
        },
      };

      const renderer = (
        host as unknown as {
          renderer: {
            kernel: {
              assets: Parameters<typeof EcsGpuTextureSync>[0]['assets'];
              capabilities: { compute: boolean };
            };
            registerFeature: Parameters<typeof EcsGpuTextureSync>[0]['installKernelFeature'];
            unregisterFeature: Parameters<typeof EcsGpuTextureSync>[0]['uninstallKernelFeature'];
            registerExternalTexture: Parameters<
              typeof EcsGpuTextureSync
            >[0]['registerExternalTexture'];
            unregisterExternalTexture: Parameters<
              typeof EcsGpuTextureSync
            >[0]['unregisterExternalTexture'];
          };
        }
      ).renderer;

      const registeredKeys = new Map<string, number>();
      const sync = new EcsGpuTextureSync({
        assets: renderer.kernel.assets,
        supportsCompute: true,
        installKernelFeature: (f) => renderer.registerFeature(f),
        uninstallKernelFeature: (name) => renderer.unregisterFeature(name),
        registerExternalTexture: (key, id) => {
          registeredKeys.set(String(key), id);
          return renderer.registerExternalTexture(key, id);
        },
        unregisterExternalTexture: (key) => {
          registeredKeys.delete(String(key));
          renderer.unregisterExternalTexture(key);
        },
      });

      const resolvedKey = sync.ensureGeneratedTexture(registryFacade, fakeTexHandle, gpuTexAsset);
      expect(resolvedKey).toBeDefined();
      sync.prepareFrame();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 5]) } },
          { component: Camera, data: perspective({ fov: 1, aspect: 1, near: 0.1, far: 100 }) },
        )
        .unwrap();
      propagateTransforms(world);
      host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 6301 }).unwrap();
      await host.readbackTicket(6301);
      sync.notifyFrameSubmitted();

      expect(uncapturedErrors).toEqual([]);
      expect(registeredKeys.has(String(resolvedKey))).toBe(true);
      expect(sync.resolveGeneratedTextureId(registryFacade, fakeTexHandle, gpuTexAsset)).toBe(
        registeredKeys.get(String(resolvedKey)),
      );

      sync.dispose();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
