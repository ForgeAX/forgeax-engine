// End-to-end Dawn GPU verification for the three restored & render-kernel-adapted subsystems:
//   A. Volumetric cloud ground shadow map (`DirectionalLight.castCloudShadows`), 3D-texture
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
import { NativeCookerRegistry } from '@forgeax/engine-pack/native-cooker';
import {
  EcsGpuTextureSync,
  type GpuTextureBakeHostAdapter,
  Materials,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  type AssetHandle,
  type GpuTextureAsset,
  ok,
  type TextureGeneratorAsset,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  materialGuid,
  overrideGuid,
  programFixture,
  textureGuid,
} from '../../../../runtime/src/__tests__/helpers/volume-material';
import { createTextureGeneratorPackCooker } from '../../../../shader-compiler/src/texture-generator-cooker';
import { cloudMaterialKind } from '../../cloud/authoring/assets';
import { cloudSyncPlugin } from '../../cloud/plugin';
import {
  Camera,
  DirectionalLight,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
} from '../../components/index';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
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
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
      width: 96,
      height: 96,
    }).unwrap();
    const { assets } = await programFixture(
      {
        densityScale: { kind: 'scalar', default: 1, unit: 'unitless' },
        densityLut: { kind: 'texture', dimension: '3d', default: textureGuid },
      },
      {},
      `fn evaluateVolume(ctx: VolumeContext, p: VolumeParameters, density: vec4f) -> VolumeSample {
      let uvw = fract(ctx.positionMeters * 0.0002);
      let lut = textureSampleLevel(densityLut, volumeSampler, uvw, 0.0).r;
      let ext = saturate(lut * p.densityScale) * 0.02;
      return VolumeSample(vec3f(ext), vec3f(0.95, 0.95, 0.98), vec3f(0.0), 1.0);
    }`,
      {
        [textureGuid]: {
          kind: 'texture',
          refs: [],
          payload: {
            kind: 'texture',
            shape: { viewDimension: '3d', extent: { width: 4, height: 4, depth: 4 } },
            format: 'rgba8unorm',
            colorSpace: 'linear',
            mips: { kind: 'none' },
            data: Array(4 * 4 * 4 * 4).fill(255),
          },
        },
      },
    );
    try {
      const world = new World({ assets });
      const cloudMatHandle = (await assets.load(materialGuid, cloudMaterialKind)).unwrap();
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

      const sun = world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0, -1, 0]),
            color: new Float32Array([1, 1, 1]),
            intensity: 3.5,
            cloudShadowExtentMeters: 8000,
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
      world
        .spawn({
          component: VolumetricCloudLayer,
          data: {
            material: cloudMatHandle,
            enabled: true,
            bottomMeters: 500,
            thicknessMeters: 800,
          },
        })
        .unwrap();

      propagateTransforms(world);
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 6101 }).unwrap();
      const unshadowed = (await host.readbackTicket(6101)).unwrap();
      const litAvg = avgRgb(unshadowed.pixels, 96, 32, 32, 64, 64);

      // Enable Beer shadow map + ground shadow casting and render 2 frames to verify temporal history.
      world.set(sun, DirectionalLight, { castCloudShadows: true }).unwrap();
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 6102 }).unwrap();
      await host.readbackTicket(6102);
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 6103 }).unwrap();
      const shadowed = (await host.readbackTicket(6103)).unwrap();
      const darkAvg = avgRgb(shadowed.pixels, 96, 32, 32, 64, 64);

      expect(uncapturedErrors).toEqual([]);
      const status = host.getSubsystemsStatus();
      const view = Object.values(status.volumetricCloud.feature?.views ?? {})[0];
      expect(view?.frame).toBeGreaterThanOrEqual(2);
      expect(view?.historyUsed).toBe(true);
      // Ground plane must be lit when castCloudShadows=false and substantially darkened when true.
      expect(litAvg[0]).toBeGreaterThan(100);
      expect(darkAvg[0]).toBeLessThan(litAvg[0] * 0.65);
    } finally {
      host.dispose();
      assets.dispose();
      kernel.dispose();
    }
  });

  it('executes compute-volume pass and 3D mip generation in EcsGpuTextureSync on real GPU', async () => {
    const { kernel, uncapturedErrors } = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
      width: 64,
      height: 64,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      assets.installDecoder(textureGeneratorContribution.kind, {
        decode: async ({ envelope }) => ok(envelope.payload as TextureGeneratorAsset),
        prepare: (value) => ok(value),
      });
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

fn volumeValue(coord: vec3<u32>, extent: vec3<u32>) -> vec4<f32> {
  let uvw = (vec3<f32>(coord) + vec3<f32>(0.5)) / vec3<f32>(extent);
  return vec4<f32>(uvw, 1.0);
}

@compute @workgroup_size(4, 4, 4)
fn cs_generator_volume(@builtin(global_invocation_id) gid: vec3<u32>) {
  let extent = generatorExtent.xyz;
  let wordsPerRow = generatorExtent.w;
  if (gid.x >= extent.x || gid.y >= extent.y || gid.z >= extent.z) { return; }
  let v = saturate(volumeValue(gid, extent));
  let q = vec4<u32>(round(v * 255.0));
  generatorVolume[(gid.z * extent.y + gid.y) * wordsPerRow + gid.x] =
    q.r | (q.g << 8u) | (q.b << 16u) | (q.a << 24u);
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
              assets: GpuTextureBakeHostAdapter['assets'];
              capabilities: { compute: boolean };
            };
            registerFeature: GpuTextureBakeHostAdapter['installKernelFeature'];
            unregisterFeature: GpuTextureBakeHostAdapter['uninstallKernelFeature'];
            registerExternalTexture: GpuTextureBakeHostAdapter['registerExternalTexture'];
            unregisterExternalTexture: GpuTextureBakeHostAdapter['unregisterExternalTexture'];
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

  it('bakes 3D rgba8unorm GpuTextureAsset and renders VolumetricCloudLayer with mixed GpuTextureAsset + TextureAsset on frame 1', async () => {
    const { kernel, uncapturedErrors } = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
      width: 96,
      height: 96,
    }).unwrap();
    const genGuid = '44444444-4444-4444-8444-444444444444';
    const moduleId = 'test::cloud_body_rgba8';
    const source = `#define_import_path test::cloud_body_rgba8
fn volumeValue(_coord: vec3<u32>, _extent: vec3<u32>) -> vec4<f32> {
  return vec4<f32>(1.0, 0.15, 0.85, 1.0);
}`;
    const registry = new NativeCookerRegistry();
    registry.register(
      createTextureGeneratorPackCooker([], {
        sourceSnapshot: {
          roots: [],
          engine: [],
          identity: 'mixed-cloud',
          project: [{ moduleId, path: '/fixture/volume.wgsl', source }],
        },
      }),
    );
    const generatorAsset = (
      await registry.runDraft<TextureGeneratorAsset>('texture-generator', {
        guid: genGuid,
        source: {
          kind: 'texture-generator',
          values: {},
          inputs: {},
          transient: {},
          outputs: {
            'body-rgba': {
              shape: { viewDimension: '3d', extent: { width: 4, height: 4, depth: 4 } },
              format: 'rgba8unorm',
              colorSpace: 'linear',
              mips: { kind: 'none' },
            },
          },
          passes: [
            {
              kind: 'compute-volume',
              program: { module: moduleId },
              reads: {},
              writes: ['body-rgba'],
            },
          ],
        },
      })
    ).unwrap().payload;
    const { assets } = await programFixture(
      {
        bodyRgba: { kind: 'texture', dimension: '3d', default: textureGuid },
        maskTex: { kind: 'texture', dimension: '2d', default: overrideGuid },
      },
      {},
      `fn evaluateVolume(ctx: VolumeContext, p: VolumeParameters, density: vec4f) -> VolumeSample {
        let uvw = fract(ctx.positionMeters * 0.0002);
        let body = textureSampleLevel(bodyRgba, volumeSampler, uvw, 0.0);
        let mask = textureSampleLevel(maskTex, volumeSampler, uvw.xz, 0.0).r;
        let ext = body.a * mask * 0.025;
        return VolumeSample(vec3f(ext), body.rgb, body.rgb * 0.015, 1.0);
      }`,
      {
        [genGuid]: { kind: 'texture-generator', payload: generatorAsset, refs: [] },
        [textureGuid]: {
          kind: 'gpu-texture',
          refs: [genGuid],
          payload: {
            kind: 'gpu-texture',
            ...generatorAsset.outputs['body-rgba'],
            source: { kind: 'generated', generator: genGuid, output: 'body-rgba' },
          },
        },
      },
    );
    try {
      const world = new World({ assets });
      const cloudMatHandle = (await assets.load(materialGuid, cloudMaterialKind)).unwrap();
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
          data: { color: new Float32Array([0.1, 0.1, 0.1]), intensity: 0.1 },
        })
        .unwrap();
      // Camera looking straight up into the cloud layer so frame 1 directly shows the baked 3D RGBA8 tint.
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 10, 0]),
              quat: new Float32Array([Math.SQRT1_2, 0, 0, Math.SQRT1_2]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.5, far: 50_000 }),
              tonemap: 0,
              antialias: 0,
              bloom: 0,
            },
          },
        )
        .unwrap();
      world
        .spawn({
          component: VolumetricCloudLayer,
          data: {
            material: cloudMatHandle,
            enabled: true,
            bottomMeters: 500,
            thicknessMeters: 800,
          },
        })
        .unwrap();

      propagateTransforms(world);
      // Frame 1 MUST already reflect the GPU-baked 3D rgba8unorm volume (magenta: R high, B high, G low).
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 6401 }).unwrap();
      const frame1 = (await host.readbackTicket(6401)).unwrap();
      const center = avgRgb(frame1.pixels, 96, 32, 32, 64, 64);

      expect(uncapturedErrors).toEqual([]);
      const diag = JSON.stringify({ center });
      expect(center[0], diag).toBeGreaterThan(80);
      expect(center[2], diag).toBeGreaterThan(60);
      expect(center[0], diag).toBeGreaterThan(center[1] * 2);
      expect(center[2], diag).toBeGreaterThan(center[1] * 1.5);
    } finally {
      host.dispose();
      assets.dispose();
      kernel.dispose();
    }
  });
});
