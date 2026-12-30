import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import {
  VOLUME_MEMBER_FLOATS,
  VOLUME_SET_BYTES,
} from '@forgeax/engine-shader/feature-volumetric-fog';
import { expect, it, vi } from 'vitest';
import {
  Atmosphere,
  Camera,
  DirectionalLight,
  perspective,
  VolumetricFog,
  VolumetricFogSamplingValue,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

it('binds and integrates global exponential fog on both sides of its reference height', async () => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
    shadowMapSize: 128,
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const groups = vi.spyOn(native, 'createBindGroup');
  // Permit test readback of the real ring without changing its upload or binding.
  const create = native.createBuffer.bind(native);
  const buffers = vi
    .spyOn(native, 'createBuffer')
    .mockImplementation((desc) =>
      create(
        desc.label === 'kernel.frame-uniform-ring'
          ? { ...desc, usage: desc.usage | GPUBufferUsage.COPY_SRC }
          : desc,
      ),
    );
  const staging = create({
    size: VOLUME_SET_BYTES,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const eye = world
      .spawn(
        { component: Transform, data: { pos: Float32Array.of(0, 0, 0) } },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
        },
      )
      .unwrap();
    const sun = world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: Float32Array.of(0, -1, 0),
          color: Float32Array.of(1, 1, 1),
          intensity: 4,
        },
      })
      .unwrap();
    const fog = world
      .spawn({
        component: VolumetricFog,
        data: {
          light: sun,
          extinction: Float32Array.of(0.02, 0.02, 0.02),
          albedo: Float32Array.of(1, 1, 1),
          sampling: VolumetricFogSamplingValue.uniform,
          maxDistance: 10,
          heightFalloff: 0.25,
          baseHeight: 0,
        },
      })
      .unwrap();
    const values: number[] = [];
    const read = async (binding: GPUBufferBinding) => {
      const size = binding.size;
      if (!size) throw new Error('Missing uniform range');
      const encoder = native.createCommandEncoder();
      encoder.copyBufferToBuffer(binding.buffer, binding.offset ?? 0, staging, 0, size);
      native.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const data = new Float32Array(staging.getMappedRange().slice(0, size));
      staging.unmap();
      return data;
    };
    for (const [index, baseHeight] of [-4, 0, 4, 8, 8, 8, 8, 8].entries()) {
      // A cut invalidates a stationary view even when no optical inputs change.
      if (index === 5) world.set(eye, Camera, { historyVersion: 1 }).unwrap();
      const aerial = index === 7;
      if (aerial) world.spawn({ component: Atmosphere, data: {} }).unwrap();
      world.set(fog, VolumetricFog, { baseHeight }).unwrap();
      const ticket = 170 + index;
      host.renderWorld(world, { width: 64, height: 64, readbackTicketId: ticket }).unwrap();
      const result = (await host.readbackTicket(ticket)).unwrap();
      const group = groups.mock.calls
        .map(([desc]) => Array.from(desc.entries))
        .reverse()
        .find((entries) => {
          const r = entries.find((e) => e.binding === 1)?.resource;
          return (
            r &&
            'buffer' in r &&
            r.size === VOLUME_SET_BYTES &&
            entries.some((e) => e.binding === 12)
          );
        });
      const binding = group?.find((e) => e.binding === 1)?.resource;
      const view = group?.find((e) => e.binding === 0)?.resource;
      if (!binding || !('buffer' in binding) || !view || !('buffer' in view))
        throw new Error('Missing volume integration uniforms');
      const row = (await read(binding)).subarray(VOLUME_MEMBER_FLOATS, 2 * VOLUME_MEMBER_FLOATS);
      const camera = await read(view);
      expect(row[7]).toBe(VolumetricFogSamplingValue.uniform);
      expect(row[8]).toBeCloseTo(0.02);
      expect(row[23]).toBe(10);
      // Normalized HG consumes the same incident irradiance with or without the aerial LUT.
      expect(row[24]).toBe(4);
      const historyValid = index === 4 || index === 6;
      expect(row[31]).toBe(historyValid ? 1 : 0);
      expect(camera[235]).toBe(historyValid ? 1 : 0);
      expect(row[34]).toBe(0.25);
      expect(row[35]).toBe(baseHeight);
      expect(camera[319]).toBe(aerial ? 1 : 0);
      values.push(result.pixels[(32 * 64 + 32) * 4] ?? 0);
    }
    expect(await native.popErrorScope()).toBeNull();
    expect(values[1]).toBeGreaterThan(values[0] ?? 0);
    expect(values[2]).toBeGreaterThan(values[1] ?? 0);
    expect(values[3]).toBeGreaterThan(values[2] ?? 0);
  } finally {
    staging.destroy();
    buffers.mockRestore();
    groups.mockRestore();
    host.dispose();
    kernel.dispose();
    assets.dispose();
  }
});
