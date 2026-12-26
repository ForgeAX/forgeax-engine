// Cloud layer acceptance on the kernel render host: the layer is authored as an ECS component and
// rendered by `KernelRenderHost.renderWorld` on a real device.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { Transform } from '@forgeax/engine-scene';
import { ok, type TextureAsset } from '@forgeax/engine-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOwnedHeadlessKernel } from '../../__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../../bridge/kernel-render-host';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/index';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import { worldRenderResources } from '../../resource-scope';
import { cloudMaterialInstanceKind, cloudMaterialKind } from '../authoring/assets';
import { cloudIdentity } from '../authoring/identity';
import {
  CLOUD_REFERENCE_TEXTURE_ROLES,
  type CloudMaterialAsset,
  type CloudMaterialInstanceAsset,
  type CloudParameter,
} from '../contracts';
import { CLOUD_FRAME, cloudComposeWgsl } from '../kernel-wgsl';

afterEach(() => vi.restoreAllMocks());

const SIZE = 96;

async function createScene() {
  const kernel = await createOwnedHeadlessKernel();
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: new Float32Array([-0.3, -0.75, -0.5]),
        color: new Float32Array([1, 0.96, 0.88]),
        intensity: 3.5,
      },
    })
    .unwrap();
  const eye: [number, number, number] = [0, 2, 0];
  const target: [number, number, number] = [0, 12, -10];
  const camera = world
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
  let ticket = 9100;
  const frame = async (): Promise<Uint8Array> => {
    ticket++;
    host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: ticket }).unwrap();
    return (await host.readbackTicket(ticket)).unwrap().pixels;
  };
  return {
    host,
    assets,
    world,
    camera,
    frame,
    cloud: () => host.getSubsystemsStatus().volumetricCloud,
    dispose() {
      host.dispose();
      kernel.dispose();
    },
  };
}

function luminance(pixels: Uint8Array): { mean: number; min: number; max: number } {
  let sum = 0;
  let min = 255;
  let max = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const value = ((pixels[i] ?? 0) + (pixels[i + 1] ?? 0) + (pixels[i + 2] ?? 0)) / 3;
    sum += value;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return { mean: sum / (pixels.length / 4), min, max };
}

function meanDifference(a: Uint8Array, b: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  return sum / a.length;
}

function setLayer(world: World, entity: EntityHandle, data: Record<string, unknown>): void {
  world.set(entity, VolumetricCloudLayer, data as never).unwrap();
}

const PROCEDURAL = {
  enabled: true,
  bottomMeters: 800,
  thicknessMeters: 2500,
  extinctionOverridePerMeter: 0.0025,
  coverageBias: 0.45,
};

describe('cloud layer on the kernel render host [dawn]', () => {
  it('resizes depth and cloud history on live trace changes and resets on a new sampling policy', async () => {
    const scene = await createScene();
    try {
      const entity = scene.world
        .spawn({ component: VolumetricCloudLayer, data: PROCEDURAL })
        .unwrap();
      for (const divisor of [4, 2, 4]) {
        setLayer(scene.world, entity, { viewTraceDownsample: divisor });
        const first = await scene.frame();
        expect(scene.cloud().feature?.traceSize).toEqual([SIZE / divisor, SIZE / divisor]);
        expect(scene.cloud().feature?.historyUsed).toBe(false);
        expect(luminance(first).max - luminance(first).min).toBeGreaterThan(15);
        await scene.frame();
        expect(scene.cloud().feature?.historyUsed).toBe(true);
      }
      setLayer(scene.world, entity, { viewDistanceToMaxSamplesMeters: 3100, viewMinSamples: 12 });
      await scene.frame();
      expect(scene.cloud().feature?.historyUsed).toBe(false);
      await scene.frame();
      expect(scene.cloud().feature?.historyUsed).toBe(true);
    } finally {
      scene.dispose();
    }
  });

  it('traces at quarter resolution, reuses history and stays stable on a still view', async () => {
    const scene = await createScene();
    try {
      const clear = await scene.frame();
      expect(scene.cloud().active).toBe(false);
      scene.world.spawn({ component: VolumetricCloudLayer, data: PROCEDURAL }).unwrap();

      const first = await scene.frame();
      const status = scene.cloud();
      expect(status.issue).toBeUndefined();
      expect(status.active).toBe(true);
      expect(status.feature?.medium).toBe('procedural');
      expect(status.feature?.traceSize).toEqual([SIZE / 4, SIZE / 4]);
      expect(status.feature?.historyUsed).toBe(false);
      expect(luminance(first).mean).toBeGreaterThan(luminance(clear).mean + 12);
      // The layer has structure: it is neither a flat tint nor a saturated frame.
      expect(luminance(first).max - luminance(first).min).toBeGreaterThan(20);

      let previous = first;
      let settled = 0;
      for (let index = 0; index < 8; index++) {
        const next = await scene.frame();
        settled = meanDifference(previous, next);
        previous = next;
      }
      expect(scene.cloud().feature?.historyUsed).toBe(true);
      expect(scene.cloud().feature?.historyResets).toBe(1);
      // A converged checkerboard cycle no longer changes the picture.
      expect(settled).toBeLessThan(1.5);
      expect(meanDifference(first, previous)).toBeLessThan(12);
    } finally {
      scene.dispose();
    }
  });

  it('follows edits to the layer and discards history on a new initialization revision', async () => {
    const scene = await createScene();
    try {
      const entity = scene.world
        .spawn({ component: VolumetricCloudLayer, data: PROCEDURAL })
        .unwrap();
      let dense = await scene.frame();
      for (let index = 0; index < 5; index++) dense = await scene.frame();

      setLayer(scene.world, entity, { coverageBias: -0.6 });
      let sparse = await scene.frame();
      for (let index = 0; index < 5; index++) sparse = await scene.frame();
      expect(luminance(sparse).mean).toBeLessThan(luminance(dense).mean - 4);
      expect(scene.cloud().feature?.historyResets).toBe(1);

      setLayer(scene.world, entity, { initializationRevision: 7 });
      await scene.frame();
      expect(scene.cloud().feature?.historyResets).toBe(2);
      expect(scene.cloud().feature?.historyUsed).toBe(false);
      await scene.frame();
      expect(scene.cloud().feature?.historyUsed).toBe(true);

      setLayer(scene.world, entity, { enabled: false });
      const off = await scene.frame();
      expect(scene.cloud().active).toBe(false);
      expect(luminance(off).mean).toBeLessThan(luminance(sparse).mean);
      setLayer(scene.world, entity, { enabled: true });
      await scene.frame();
      expect(scene.cloud().active).toBe(true);
      expect(scene.cloud().feature?.historyResets).toBe(3);
    } finally {
      scene.dispose();
    }
  });

  it('renders the Beer shadow map and lights the layer from it', async () => {
    const scene = await createScene();
    try {
      const entity = scene.world
        .spawn({
          component: VolumetricCloudLayer,
          data: { ...PROCEDURAL, castCloudShadows: false, shadowMode: 0 },
        })
        .unwrap();
      let marched = await scene.frame();
      for (let index = 0; index < 5; index++) marched = await scene.frame();
      expect(scene.cloud().feature?.shadow).toBeUndefined();

      setLayer(scene.world, entity, {
        castCloudShadows: true,
        shadowMode: 1,
        shadowResolution: 128,
        shadowMapSpatialPasses: 2,
        shadowExtentMeters: 40000,
        initializationRevision: 1,
      });
      let mapped = await scene.frame();
      for (let index = 0; index < 5; index++) mapped = await scene.frame();
      const shadow = scene.cloud().feature?.shadow;
      expect(shadow?.resolution).toBe(32);
      expect(shadow?.extentMeters).toBe(40000);
      // The anchor sits on the published map's texel grid.
      const texel = 40000 / 32;
      const along = (axis: readonly [number, number, number]) =>
        (shadow?.origin[0] ?? 0) * axis[0] +
        (shadow?.origin[1] ?? 0) * axis[1] +
        (shadow?.origin[2] ?? 0) * axis[2];
      for (const axis of [shadow?.right, shadow?.up]) {
        const cells = along(axis as readonly [number, number, number]) / texel;
        expect(Math.abs(cells - Math.round(cells))).toBeLessThan(1e-3);
      }
      // Map lighting still self-shadows: the layer stays lit, structured and close to the march.
      expect(luminance(mapped).mean).toBeGreaterThan(20);
      expect(meanDifference(mapped, marched)).toBeLessThan(40);

      setLayer(scene.world, entity, {
        selfShadow: false,
        shadowMode: 0,
        initializationRevision: 2,
      });
      let unshadowed = await scene.frame();
      for (let index = 0; index < 5; index++) unshadowed = await scene.frame();
      expect(luminance(unshadowed).mean).toBeGreaterThan(luminance(mapped).mean + 2);
    } finally {
      scene.dispose();
    }
  });

  it('displays transmittance and the silhouette contour through the diagnostic modes', async () => {
    const scene = await createScene();
    try {
      const entity = scene.world
        .spawn({ component: VolumetricCloudLayer, data: PROCEDURAL })
        .unwrap();
      let lit = await scene.frame();
      for (let index = 0; index < 4; index++) lit = await scene.frame();
      setLayer(scene.world, entity, { diagnosticMode: 3 });
      let transmittance = await scene.frame();
      for (let index = 0; index < 4; index++) transmittance = await scene.frame();
      // Grey transmittance: equal channels, dark where the lit view is bright.
      let channelSpread = 0;
      for (let i = 0; i < transmittance.length; i += 4) {
        channelSpread = Math.max(
          channelSpread,
          Math.abs((transmittance[i] ?? 0) - (transmittance[i + 2] ?? 0)),
        );
      }
      expect(channelSpread).toBeLessThanOrEqual(2);
      expect(meanDifference(lit, transmittance)).toBeGreaterThan(4);
      setLayer(scene.world, entity, { diagnosticMode: 4 });
      let contour = await scene.frame();
      for (let index = 0; index < 4; index++) contour = await scene.frame();
      expect(meanDifference(contour, transmittance)).toBeGreaterThan(1);
    } finally {
      scene.dispose();
    }
  });

  it('renders a cooked sampled material from its reference textures', async () => {
    const scene = await createScene();
    try {
      const { assets, world } = scene;
      // The publication that names assets by GUID is the pack runtime's; this test stands in for
      // it at the resource scope and leaves decoding, upload and rendering to the engine.
      assets.installDecoder(cloudMaterialKind, {
        decode: async ({ envelope }) => ok(envelope.payload as CloudMaterialAsset),
        prepare: (value) => ok(value),
      });
      assets.installDecoder(cloudMaterialInstanceKind, {
        decode: async ({ envelope }) => ok(envelope.payload as CloudMaterialInstanceAsset),
        prepare: (value) => ok(value),
      });
      const guid = (index: number) => `00000000-0000-7000-8000-${String(index).padStart(12, '0')}`;
      const parameters: Record<string, CloudParameter> = {
        useDetail: { kind: 'static', default: false },
        albedo: { kind: 'vector', default: [1, 1, 1, 1] },
        ...Object.fromEntries(
          Object.entries({
            layoutScaleMeters: 6000,
            coverageBias: 0,
            extinctionPerMeter: 0.004,
            layoutWeight: 1,
            maskWeight: 1,
            profileWeight: 1,
            bodyWeight: 1,
            erosionWeight: 1,
          }).map(([name, value]) => [name, { kind: 'scalar', unit: 'unitless', default: value }]),
        ),
        ...Object.fromEntries(
          CLOUD_REFERENCE_TEXTURE_ROLES.map(([role, dimension], index) => [
            role,
            {
              kind: 'texture',
              dimension,
              default: guid(index),
              colorSpace: 'linear',
              mipLevels: 1,
            },
          ]),
        ),
      };
      const material = assets
        .create(cloudMaterialKind, {
          kind: 'cloud-material',
          version: 1,
          model: 'program',
          cookIdentity: 'sampled-cook',
          densityKernelIdentity: 'a'.repeat(64),
          parameters,
          variants: [false, true].map((useDetail) => ({
            staticValues: { useDetail },
            programIdentity: `detail-${useDetail}`,
            artifact: 'fixture',
            compilerIdentity: 'fixture',
            programDigest: 'fixture',
            bindings: [],
          })),
        } satisfies CloudMaterialAsset)
        .unwrap();
      const instance = assets
        .create(cloudMaterialInstanceKind, {
          kind: 'cloud-material-instance',
          version: 1,
          material: 'material-guid',
          parameterIdentity: cloudIdentity(parameters),
          overrides: {},
        } satisfies CloudMaterialInstanceAsset)
        .unwrap();
      // Blotchy layout pattern; the other references are uniform.
      const side = 16;
      const textures = new Map(
        CLOUD_REFERENCE_TEXTURE_ROLES.map(([role, dimension], index) => {
          const depth = dimension === '3d' ? side : 1;
          const data = new Uint8Array(side * side * depth * 4);
          for (let texel = 0; texel < side * side * depth; texel++) {
            const x = texel % side;
            const y = Math.floor(texel / side) % side;
            const blotch = role === 'layoutPattern' ? ((x >> 2) + (y >> 2)) % 2 : 1;
            data.fill(blotch * 255, texel * 4, texel * 4 + 4);
          }
          const texture: TextureAsset = {
            kind: 'texture',
            shape:
              dimension === '3d'
                ? { viewDimension: '3d', extent: { width: side, height: side, depth: side } }
                : { viewDimension: '2d', extent: { width: side, height: side } },
            format: 'rgba8unorm',
            colorSpace: 'linear',
            mips: { kind: 'none' },
            data,
          };
          return [guid(index), assets.create(texture).unwrap()] as const;
        }),
      );
      const scope = worldRenderResources(world);
      vi.spyOn(scope, 'sourceForAsset').mockImplementation((handle) =>
        handle === material ? { guid: 'material-guid' } : { guid: 'instance-guid' },
      );
      vi.spyOn(scope, 'handleForGuid').mockImplementation((id) => textures.get(id));

      const clear = await scene.frame();
      world
        .spawn({
          component: VolumetricCloudLayer,
          data: {
            material,
            materialInstance: instance as never,
            bottomMeters: 800,
            thicknessMeters: 2500,
          },
        })
        .unwrap();
      let sampled = await scene.frame();
      for (let index = 0; index < 5; index++) sampled = await scene.frame();
      const status = scene.cloud();
      expect(status.issue).toBeUndefined();
      expect(status.feature?.medium).toBe('sampled');
      expect(luminance(sampled).mean).toBeGreaterThan(luminance(clear).mean + 8);
      expect(luminance(sampled).max - luminance(sampled).min).toBeGreaterThan(20);
    } finally {
      scene.dispose();
    }
  });
});

it('distinguishes far opaque pixels from clear sky when sampling the scene depth', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter unavailable');
  const device = await adapter.requestDevice();
  try {
    const module = device.createShaderModule({
      code:
        cloudComposeWgsl(false) +
        `
@fragment fn probe() -> @location(0) f32 {
  return cloud_scene_meters(vec2f(0.5));
}`,
    });
    const pipeline = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs_main' },
      fragment: { module, entryPoint: 'probe', targets: [{ format: 'r32float' }] },
    });
    const depth = device.createTexture({
      size: [1, 1],
      format: 'depth32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const output = device.createTexture({
      size: [1, 1],
      format: 'r32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const frame = new Float32Array(CLOUD_FRAME.floats);
    for (const i of [0, 5, 10, 15]) frame[CLOUD_FRAME.invViewProj + i] = 1;
    const uniform = device.createBuffer({
      size: frame.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(uniform, 0, frame);
    const bindings = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: depth.createView() },
      ],
    });
    const readback = device.createBuffer({
      size: 512,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder();
    const opaque = Math.fround(2 ** -20);
    for (const [index, depthClearValue] of [0, opaque].entries()) {
      encoder
        .beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: depth.createView(),
            depthLoadOp: 'clear',
            depthStoreOp: 'store',
            depthClearValue,
          },
        })
        .end();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: output.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 0],
          },
        ],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindings);
      pass.draw(3);
      pass.end();
      encoder.copyTextureToBuffer(
        { texture: output },
        { buffer: readback, offset: index * 256 },
        [1, 1],
      );
    }
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(readback.getMappedRange());
    expect(values[0]).toBeGreaterThan(1_000_000);
    expect(values[64]).toBe(opaque);
    readback.unmap();
  } finally {
    device.destroy();
  }
});
